//! The Solana mirror end to end, with both chains replaced by JSON-RPC servers on this
//! machine: nothing here reaches KUB or Solana.

use alloy_primitives::{Address, B256, U256, address};
use alloy_sol_types::{SolCall, SolEvent};
use axum::body::Body;
use axum::http::{Request, StatusCode};
use axum::routing::post;
use axum::{Json, Router};
use base64::Engine;
use beatmint_engine::beatmap::FORMAT;
use beatmint_engine::{AudioHash, Beatmap, Difficulty, Note};
use beatmint_server::chain::Chain;
use beatmint_server::config::{ChainConfig, Config};
use beatmint_server::level_limits::LevelLimits;
use beatmint_server::relayer::{Relayer, closeRoundCall, mintCall};
use beatmint_server::solana::{
    DEVNET_GENESIS, Keypair, LevelMinted, MEMO_PROGRAM, RoundClosed, SolanaMirror, Status,
};
use beatmint_server::song_limits::SongLimits;
use beatmint_server::store::Store;
use beatmint_server::{AppState, app};
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tower::ServiceExt;

const HOST_PASSCODE: &str = "let-the-host-in";
/// Anvil's first well-known test key. Public; never holds real funds.
const TEST_KEY: &str = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const LEVELS: Address = address!("0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512");
const VAULT: Address = address!("0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0");
const WINNER: Address = address!("0x3942a6666Eb8B02566e067215506eF9de59a0bbF");
const LEVEL_ID: u64 = 7;
const PRIZE: u64 = 300_000;
const SONG: &[u8] = b"the level's song";

fn beatmap() -> Beatmap {
    let beatmap = Beatmap {
        format: FORMAT,
        difficulty: Difficulty::Normal,
        bpm_x100: 12000,
        offset_ms: 0,
        duration_ms: 30_000,
        notes: (0..40)
            .map(|i| Note {
                t_ms: 1000 + i * 500,
                lane: (i % 4) as u8,
            })
            .collect(),
        rage: None,
        audio_hash: Some(AudioHash::of(SONG)),
    };
    beatmap.validate().unwrap();
    beatmap
}

fn word(value: u64) -> String {
    format!("{:#x}", B256::from(U256::from(value)))
}

async fn serve(router: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    url
}

/// An address on this machine where nothing listens: a chain that is down.
async fn dead_url() -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    format!("http://{}", listener.local_addr().unwrap())
}

fn reply(result: Value) -> Json<Value> {
    Json(json!({ "jsonrpc": "2.0", "id": 1, "result": result }))
}

/// A stand-in for KUB: it accepts the minter's transactions and answers with the receipt the
/// real contracts would give (a `LevelMinted` or a `RoundClosed` log).
#[derive(Default)]
struct Kub {
    /// What the transaction being prepared calls: "mint" or "close".
    preparing: Mutex<&'static str>,
    /// Every transaction taken, as (hash, what it called).
    sent: Mutex<Vec<(String, &'static str)>>,
}

impl Kub {
    fn logs(kind: &str, beatmap_hash: &str) -> Value {
        match kind {
            "mint" => json!([{
                "address": LEVELS,
                "topics": [LevelMinted::SIGNATURE_HASH, word(LEVEL_ID), WINNER.into_word(), beatmap_hash],
                "data": "0x",
            }]),
            "close" => json!([{
                "address": VAULT,
                "topics": [RoundClosed::SIGNATURE_HASH, word(LEVEL_ID), word(0), WINNER.into_word()],
                "data": word(PRIZE),
            }]),
            _ => json!([]),
        }
    }

    /// A transaction as if a browser's wallet had sent it; returns its hash.
    fn mined(&self, kind: &'static str) -> String {
        let mut sent = self.sent.lock().unwrap();
        let hash = format!("0x{:064x}", 0xbea7_0000u64 + sent.len() as u64);
        sent.push((hash.clone(), kind));
        hash
    }

    async fn router(self: Arc<Self>, beatmap_hash: String) -> String {
        let kub = self;
        serve(Router::new().route(
            "/",
            post(move |Json(request): Json<Value>| {
                let (kub, beatmap_hash) = (kub.clone(), beatmap_hash.clone());
                async move {
                    let params = &request["params"];
                    match request["method"].as_str().unwrap_or_default() {
                        "eth_estimateGas" => {
                            let data = params[0]["data"].as_str().unwrap_or_default();
                            let selector = |bytes: [u8; 4]| alloy_primitives::hex::encode_prefixed(bytes);
                            *kub.preparing.lock().unwrap() = if data.starts_with(&selector(mintCall::SELECTOR)) {
                                "mint"
                            } else if data.starts_with(&selector(closeRoundCall::SELECTOR)) {
                                "close"
                            } else {
                                "other"
                            };
                            reply(json!("0x30000"))
                        }
                        "eth_gasPrice" => reply(json!("0x3b9aca00")),
                        "eth_getTransactionCount" => reply(json!(format!("{:#x}", kub.sent.lock().unwrap().len()))),
                        "eth_sendRawTransaction" => {
                            let kind = *kub.preparing.lock().unwrap();
                            reply(json!(kub.mined(kind)))
                        }
                        "eth_getTransactionReceipt" => {
                            let hash = params[0].as_str().unwrap_or_default();
                            let sent = kub.sent.lock().unwrap();
                            match sent.iter().find(|(known, _)| known == hash) {
                                Some((_, "reverted")) => reply(json!({ "status": "0x0", "logs": Kub::logs("mint", &beatmap_hash) })),
                                Some((_, kind)) => reply(json!({ "status": "0x1", "logs": Kub::logs(kind, &beatmap_hash) })),
                                None => reply(Value::Null),
                            }
                        }
                        // Reads of the level: its beatmap hash (the level contract) and round (the vault).
                        "eth_call" => match params[0]["to"].as_str().and_then(|to| to.parse::<Address>().ok()) {
                            Some(to) if to == LEVELS => reply(json!(beatmap_hash)),
                            _ => reply(json!(word(1))),
                        },
                        _ => Json(json!({ "jsonrpc": "2.0", "id": 1, "error": { "code": -32601, "message": "no such method" } })),
                    }
                }
            }),
        ))
        .await
    }
}

/// A stand-in for Solana devnet's RPC.
struct Sol {
    genesis: &'static str,
    /// Every answer waits this long first: a chain that is slow.
    delay: Duration,
    /// This many `sendTransaction` calls are refused before one is taken.
    refuse_sends: AtomicU32,
    /// Every method called, in order.
    calls: Mutex<Vec<String>>,
    /// The transactions taken, as sent.
    taken: Mutex<Vec<Vec<u8>>>,
}

impl Sol {
    fn new() -> Sol {
        Sol {
            genesis: DEVNET_GENESIS,
            delay: Duration::ZERO,
            refuse_sends: AtomicU32::new(0),
            calls: Mutex::default(),
            taken: Mutex::default(),
        }
    }

    fn count(&self, method: &str) -> usize {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|call| *call == method)
            .count()
    }

    async fn router(self: Arc<Self>) -> String {
        let sol = self;
        serve(Router::new().route(
            "/",
            post(move |Json(request): Json<Value>| {
                let sol = sol.clone();
                async move {
                    tokio::time::sleep(sol.delay).await;
                    let method = request["method"].as_str().unwrap_or_default().to_string();
                    sol.calls.lock().unwrap().push(method.clone());
                    match method.as_str() {
                        "getGenesisHash" => reply(json!(sol.genesis)),
                        "getLatestBlockhash" => reply(json!({ "value": { "blockhash": bs58::encode([9u8; 32]).into_string() } })),
                        "sendTransaction" => {
                            if sol.refuse_sends.load(Ordering::Relaxed) > 0 {
                                sol.refuse_sends.fetch_sub(1, Ordering::Relaxed);
                                return Json(json!({ "jsonrpc": "2.0", "id": 1, "error": { "code": -32005, "message": "Node is behind" } }));
                            }
                            assert_eq!(request["params"][1]["encoding"], "base64");
                            let bytes = base64::engine::general_purpose::STANDARD
                                .decode(request["params"][0].as_str().unwrap())
                                .unwrap();
                            let signature = bs58::encode(&bytes[1..65]).into_string();
                            sol.taken.lock().unwrap().push(bytes);
                            reply(json!(signature))
                        }
                        "getSignatureStatuses" => reply(json!({ "value": [{ "confirmationStatus": "confirmed", "err": null }] })),
                        _ => Json(json!({ "jsonrpc": "2.0", "id": 1, "error": { "code": -32601, "message": "no such method" } })),
                    }
                }
            }),
        ))
        .await
    }
}

/// Checks a transaction the way a validator would (one signature, by `key`, over the
/// message; the only program is Memo) and returns its signature and the memo's JSON.
fn memo_of(transaction: &[u8], key: &Keypair) -> (String, Value) {
    assert_eq!(transaction[0], 1);
    let (signature, message) = transaction[1..].split_at(64);
    VerifyingKey::from_bytes(&key.public_bytes())
        .unwrap()
        .verify(
            message,
            &Signature::from_bytes(signature.try_into().unwrap()),
        )
        .expect("signed by the mirror's wallet");
    assert_eq!(message[..4], [1, 0, 1, 2]);
    assert_eq!(bs58::encode(&message[36..68]).into_string(), MEMO_PROGRAM);
    assert_eq!(message[68..100], [9u8; 32], "the blockhash the RPC gave");
    assert_eq!(message[100..104], [1, 1, 1, 0]);
    // The memo's length: one byte below 128, two from there on.
    let (length, start) = match message[104] {
        low if low < 0x80 => (low as usize, 105),
        low => ((low as usize & 0x7f) | (message[105] as usize) << 7, 106),
    };
    assert_eq!(message.len(), start + length);
    (
        bs58::encode(signature).into_string(),
        serde_json::from_slice(&message[start..]).expect("the memo is JSON"),
    )
}

struct Harness {
    state: Arc<AppState>,
    kub: Arc<Kub>,
    hash: String,
    dir: PathBuf,
}

fn key() -> Keypair {
    Keypair::from_seed([42; 32])
}

impl Harness {
    /// A server whose KUB is the stand-in, with its level stored and ready to mint.
    /// `solana_rpc`: where the mirror sends, or None for a server without the mirror.
    async fn new(solana_rpc: Option<String>) -> Harness {
        Harness::build(solana_rpc, 0).await
    }

    /// The same; a memo that failed its three tries is tried again `requeues` times.
    async fn build(solana_rpc: Option<String>, requeues: u32) -> Harness {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!(
            "solana-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let hash = beatmap().hash_hex();
        let kub = Arc::new(Kub::default());
        let rpc_url = kub.clone().router(hash.clone()).await;
        let chain = ChainConfig {
            rpc_url,
            public_rpc_url: "/rpc".into(),
            chain_id: 31337,
            usdt: Address::ZERO,
            levels: LEVELS,
            vault: VAULT,
            explorer_url: String::new(),
            tx_type: "auto".into(),
            sponsored: false,
        };
        let solana = solana_rpc.map(|url| {
            let mut mirror = SolanaMirror::new(key(), url, Some(dir.join("solana-mirror.jsonl")));
            mirror.request_timeout = Duration::from_millis(400);
            mirror.confirm_timeout = Duration::from_millis(400);
            mirror.retry_delay = Duration::from_millis(10);
            mirror.requeue_delay = Duration::from_millis(30);
            mirror.requeues = requeues;
            Arc::new(mirror)
        });
        let state = Arc::new(AppState {
            config: Config {
                port: 0,
                data_dir: dir.clone(),
                web_dir: None,
                audio_opus_kbps: 0,
                ffmpeg: "ffmpeg".into(),
                allow_temporary_token_uri: false,
                public_base_url: "http://test.local".into(),
                score_ttl_seconds: 600,
                mock_ai: true,
                boss_mode: false,
                relayer_max_tx_per_minute: 8,
                relayer_max_tx_per_minute_total: 600,
                relayer_low_balance_wei: U256::ZERO,
                sponsored_plays_per_guest: 3,
                public_create: true,
                public_song_cooldown_secs: 180,
                public_songs_per_hour: 20,
                public_levels_per_hour: 20,
                public_levels_max_mb: 2048,
                mock_ai_delay_ms: 0,
                mock_ai_compose_delay_ms: 0,
                chain: Some(chain.clone()),
            },
            store: Store::new(dir.clone()),
            chain: Some(Chain::rpc(chain.clone())),
            signer: None,
            relayer: None,
            providers: None,
            announcer: Default::default(),
            raids: Default::default(),
            host: beatmint_server::host::HostGate::new(Some(HOST_PASSCODE.into())),
            minter: Some(
                Relayer::named(
                    "CREATOR_PRIVATE_KEY",
                    TEST_KEY,
                    chain,
                    usize::MAX,
                    usize::MAX,
                    U256::ZERO,
                )
                .unwrap(),
            ),
            minted: Default::default(),
            scoring: tokio::sync::Mutex::new(()),
            song_limits: SongLimits::new(180, 20),
            level_limits: LevelLimits::new(20, u64::MAX),
            solana,
        });
        let h = Harness {
            state,
            kub,
            hash,
            dir,
        };
        let base = format!("/api/levels/{}", h.hash);
        let (status, _) = h
            .request(
                "PUT",
                &format!("{base}/beatmap"),
                "application/json",
                json!({ "title": "Test Level", "beatmap": beatmap() })
                    .to_string()
                    .into_bytes(),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = h
            .request("PUT", &format!("{base}/audio"), "audio/mpeg", SONG.to_vec())
            .await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        h
    }

    async fn request(
        &self,
        method: &str,
        path: &str,
        kind: &str,
        body: Vec<u8>,
    ) -> (StatusCode, Value) {
        let request = Request::builder()
            .method(method)
            .uri(path)
            .header("content-type", kind)
            .header("x-host-passcode", HOST_PASSCODE)
            .body(Body::from(body))
            .unwrap();
        let response = app(self.state.clone()).oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    async fn post(&self, path: &str, body: Value) -> (StatusCode, Value) {
        self.request(
            "POST",
            path,
            "application/json",
            body.to_string().into_bytes(),
        )
        .await
    }

    async fn get(&self, path: &str) -> (StatusCode, Value) {
        self.request("GET", path, "application/json", Vec::new())
            .await
    }

    /// The level's memos once none of them is still on its way.
    async fn settled(&self) -> Vec<Value> {
        let started = Instant::now();
        loop {
            let (status, body) = self.get(&format!("/api/solana/level/{LEVEL_ID}")).await;
            assert_eq!(status, StatusCode::OK, "{body}");
            let mirrors = body["mirrors"].as_array().cloned().unwrap();
            if !mirrors.is_empty() && mirrors.iter().all(|mirror| mirror["status"] != "pending") {
                return mirrors;
            }
            assert!(
                started.elapsed() < Duration::from_secs(20),
                "still pending: {body}"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// Mints the level and closes its round from the host screen, as on stage, and checks
    /// that KUB did both. Returns the two KUB transactions.
    async fn mint_and_close(&self) -> (String, String) {
        let (status, minted) = self
            .post("/api/host/mint", json!({ "hash": self.hash }))
            .await;
        assert_eq!(status, StatusCode::OK, "{minted}");
        assert_eq!(minted["levelId"], LEVEL_ID);
        let (status, closed) = self
            .post("/api/host/close-round", json!({ "levelId": LEVEL_ID }))
            .await;
        assert_eq!(status, StatusCode::OK, "{closed}");
        assert_eq!(closed["round"], 1);
        let sent = self.kub.sent.lock().unwrap().clone();
        let kinds: Vec<&str> = sent.iter().map(|(_, kind)| *kind).collect();
        assert_eq!(kinds, ["mint", "close"], "KUB took both transactions");
        assert_eq!(minted["txHash"], sent[0].0);
        assert_eq!(closed["txHash"], sent[1].0);
        (sent[0].0.clone(), sent[1].0.clone())
    }
}

#[tokio::test]
async fn a_mint_and_a_closed_round_on_kub_are_written_to_solana_as_memos() {
    let sol = Arc::new(Sol::new());
    // Devnet refuses the first transaction: the retry has to carry it.
    sol.refuse_sends.store(1, Ordering::Relaxed);
    let h = Harness::new(Some(sol.clone().router().await)).await;

    let (_, config) = h.get("/api/config").await;
    assert_eq!(
        config["solana"],
        json!({ "cluster": "devnet", "explorerUrl": "https://solscan.io", "address": key().public_key() })
    );

    let (mint_tx, close_tx) = h.mint_and_close().await;
    let mirrors = h.settled().await;
    assert_eq!(mirrors.len(), 2, "{mirrors:?}");

    let taken = sol.taken.lock().unwrap().clone();
    assert_eq!(taken.len(), 2);
    let mut memos: Vec<(String, Value)> = taken.iter().map(|tx| memo_of(tx, &key())).collect();
    memos.sort_by_key(|(_, memo)| memo["event"].as_str().map(|event| event != "mint"));
    assert_eq!(
        memos[0].1,
        json!({ "app": "beatmint", "event": "mint", "kubChain": 31337, "kubTx": mint_tx, "levelId": LEVEL_ID, "beatmapHash": h.hash, "winner": null, "prize": null })
    );
    // The closed round's beatmap hash was read from KUB; winner and prize are from its log.
    assert_eq!(
        memos[1].1,
        json!({ "app": "beatmint", "event": "close", "kubChain": 31337, "kubTx": close_tx, "levelId": LEVEL_ID, "beatmapHash": h.hash, "winner": format!("{WINNER:#x}"), "prize": PRIZE.to_string() })
    );
    for (mirror, (signature, memo)) in mirrors.iter().zip(&memos) {
        assert_eq!(mirror["event"], memo["event"]);
        assert_eq!(mirror["status"], "confirmed");
        assert_eq!(
            mirror["signature"], *signature,
            "the link leads to the memo's transaction"
        );
        assert_eq!(mirror["kubTx"], memo["kubTx"]);
    }
    assert_eq!(
        sol.count("sendTransaction"),
        3,
        "one refused, then one for each event"
    );
    assert_eq!(sol.count("getGenesisHash"), 1, "devnet is checked once");

    // Asking for the same mint again gives the same level and no second memo.
    let (status, again) = h.post("/api/host/mint", json!({ "hash": h.hash })).await;
    assert_eq!(
        (status, &again["levelId"]),
        (StatusCode::OK, &json!(LEVEL_ID))
    );
    assert_eq!(h.settled().await.len(), 2);

    // A server started later reads the finished memos back, so the links survive a restart.
    let later = SolanaMirror::new(
        key(),
        "http://unused".into(),
        Some(h.dir.join("solana-mirror.jsonl")),
    );
    let kept = later.of_level(31337, LEVEL_ID);
    assert_eq!(kept.len(), 2);
    assert!(
        kept.iter()
            .all(|mirror| mirror.status == Status::Confirmed && mirror.signature.is_some())
    );
    assert!(
        later.of_level(25925, LEVEL_ID).is_empty(),
        "another KUB chain's level 7 is another level"
    );
}

#[tokio::test]
async fn with_solana_down_kub_mints_and_closes_rounds_as_always() {
    let h = Harness::new(Some(dead_url().await)).await;
    h.mint_and_close().await;
    let mirrors = h.settled().await;
    assert_eq!(mirrors.len(), 2);
    for mirror in &mirrors {
        assert_eq!(mirror["status"], "failed", "{mirror}");
        assert!(mirror["signature"].is_null());
    }
    // A memo that never made it is not written down as done.
    assert!(!h.dir.join("solana-mirror.jsonl").exists());
    // And KUB still works after the mirror has given up.
    let (status, closed) = h
        .post("/api/host/close-round", json!({ "levelId": LEVEL_ID }))
        .await;
    assert_eq!(status, StatusCode::OK, "{closed}");
}

#[tokio::test]
async fn with_solana_slow_nobody_waits_for_it() {
    let mut sol = Sol::new();
    // Every answer takes far longer than the mirror is willing to wait.
    sol.delay = Duration::from_secs(5);
    let sol = Arc::new(sol);
    let h = Harness::new(Some(sol.clone().router().await)).await;
    let started = Instant::now();
    h.mint_and_close().await;
    let took = started.elapsed();
    assert!(
        took < Duration::from_millis(1500),
        "KUB waited for Solana: {took:?}"
    );
    let (_, body) = h.get(&format!("/api/solana/level/{LEVEL_ID}")).await;
    assert_eq!(
        body["mirrors"][0]["status"], "pending",
        "the memo is still being tried in the background"
    );
    for mirror in h.settled().await {
        assert_eq!(mirror["status"], "failed");
    }
    assert!(sol.taken.lock().unwrap().is_empty());
}

#[tokio::test]
async fn nothing_is_sent_to_a_cluster_that_is_not_devnet() {
    let mut sol = Sol::new();
    // Mainnet's genesis hash.
    sol.genesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
    let sol = Arc::new(sol);
    let h = Harness::new(Some(sol.clone().router().await)).await;
    h.mint_and_close().await;
    for mirror in h.settled().await {
        assert_eq!(mirror["status"], "failed");
    }
    assert_eq!(sol.count("sendTransaction"), 0);
    assert_eq!(sol.count("getLatestBlockhash"), 0);
}

#[tokio::test]
async fn the_mirror_is_off_unless_asked_for() {
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR"));
    let settings = |pairs: &'static [(&'static str, &'static str)]| {
        move |name: &str| {
            pairs
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| value.to_string())
        }
    };
    assert!(
        SolanaMirror::from_settings(settings(&[]), &dir)
            .unwrap()
            .is_none()
    );
    assert!(
        SolanaMirror::from_settings(settings(&[("SOLANA_MIRROR", "")]), &dir)
            .unwrap()
            .is_none()
    );
    assert!(
        SolanaMirror::from_settings(settings(&[("SOLANA_MIRROR", "0")]), &dir)
            .unwrap()
            .is_none()
    );
    assert!(SolanaMirror::from_settings(settings(&[("SOLANA_MIRROR", "yes")]), &dir).is_err());
    // Asked for, but there is no keypair: an error to print, not a reason to stop the server.
    let error = SolanaMirror::from_settings(
        settings(&[
            ("SOLANA_MIRROR", "1"),
            ("SOLANA_KEYPAIR", "/nonexistent/key.json"),
        ]),
        &dir,
    )
    .err()
    .unwrap();
    assert!(error.contains("just solana-keygen"), "{error}");

    // A server without the mirror: KUB as always, and the routes say that it is off.
    let h = Harness::new(None).await;
    h.mint_and_close().await;
    assert!(h.get("/api/config").await.1["solana"].is_null());
    for (status, body) in [
        h.get(&format!("/api/solana/level/{LEVEL_ID}")).await,
        h.post("/api/solana/mirror", json!({ "txHash": word(1) }))
            .await,
    ] {
        assert_eq!(
            (status, body["error"].as_str()),
            (StatusCode::NOT_FOUND, Some("solana_off"))
        );
    }
}

#[tokio::test]
async fn a_transaction_from_a_browsers_wallet_is_mirrored_once_and_only_if_kub_has_it() {
    let sol = Arc::new(Sol::new());
    let h = Harness::new(Some(sol.clone().router().await)).await;
    let mirror = |tx: &str| h.post("/api/solana/mirror", json!({ "txHash": tx }));

    for (hash, status, error) in [
        ("0x1234", StatusCode::BAD_REQUEST, "bad_hash"),
        // Nobody sent this one.
        (
            word(99).as_str(),
            StatusCode::NOT_FOUND,
            "unknown_transaction",
        ),
        // This one was mined, but reverted.
        (
            h.kub.mined("reverted").as_str(),
            StatusCode::NOT_FOUND,
            "unknown_transaction",
        ),
    ] {
        let (got, body) = mirror(hash).await;
        assert_eq!(
            (got, body["error"].as_str()),
            (status, Some(error)),
            "{hash}"
        );
    }
    // A mined transaction that minted nothing and closed nothing has nothing to mirror.
    let (status, body) = mirror(&h.kub.mined("other")).await;
    assert_eq!((status, &body["mirrors"]), (StatusCode::OK, &json!([])));

    let minted = h.kub.mined("mint");
    // The hash as some wallets show it, in capitals: the same transaction.
    let shouted = format!("0x{}", minted[2..].to_uppercase());
    let (status, body) = mirror(&shouted).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["mirrors"][0]["event"], "mint");
    assert_eq!(body["mirrors"][0]["kubTx"], minted);
    let done = h.settled().await;
    assert_eq!(done.len(), 1);
    assert_eq!(done[0]["status"], "confirmed");
    // Asked again, by anyone, as often as they like: still one memo.
    for _ in 0..3 {
        let (status, body) = mirror(&minted).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["mirrors"], json!(done));
    }
    assert_eq!(sol.taken.lock().unwrap().len(), 1);
    assert_eq!(sol.count("sendTransaction"), 1);
}

#[tokio::test]
async fn a_memo_that_failed_its_three_tries_is_kept_and_tried_again_until_it_is_through() {
    let sol = Arc::new(Sol::new());
    // Devnet refuses five times: the three tries, then two of the later ones.
    sol.refuse_sends.store(5, Ordering::Relaxed);
    let h = Harness::build(Some(sol.clone().router().await), 10).await;
    let minted = h.kub.mined("mint");
    let (status, body) = h
        .post("/api/solana/mirror", json!({ "txHash": minted }))
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    // While it waits for a later try it is shown as on its way, not as failed.
    tokio::time::sleep(Duration::from_millis(45)).await;
    let (_, waiting) = h.get(&format!("/api/solana/level/{LEVEL_ID}")).await;
    assert_eq!(waiting["mirrors"][0]["status"], "pending");
    let done = h.settled().await;
    assert_eq!(done[0]["status"], "confirmed", "{done:?}");
    assert_eq!(
        sol.count("sendTransaction"),
        6,
        "five refused, the sixth taken"
    );
    let taken = sol.taken.lock().unwrap().clone();
    assert_eq!(taken.len(), 1, "one memo, however many tries it took");
    assert_eq!(done[0]["signature"], memo_of(&taken[0], &key()).0);
}

#[tokio::test]
async fn the_later_tries_end_too_and_kub_never_noticed() {
    let sol = Arc::new(Sol::new());
    sol.refuse_sends.store(u32::MAX, Ordering::Relaxed);
    let h = Harness::build(Some(sol.clone().router().await), 4).await;
    // Minting and closing on KUB do not wait for any of it.
    let started = Instant::now();
    h.mint_and_close().await;
    assert!(started.elapsed() < Duration::from_millis(1500));
    for mirror in h.settled().await {
        assert_eq!(mirror["status"], "failed");
        assert!(mirror["signature"].is_null());
    }
    // For each of the two memos: three tries, then four later ones, then no more.
    assert_eq!(sol.count("sendTransaction"), 2 * (3 + 4));
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(sol.count("sendTransaction"), 2 * (3 + 4));
    assert!(sol.taken.lock().unwrap().is_empty());
}
