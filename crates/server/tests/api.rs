//! The HTTP API end to end, with the chain replaced by fixed answers.

use alloy_primitives::{Address, B256, Signature, address};
use alloy_signer::SignerSync;
use alloy_signer_local::PrivateKeySigner;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use beatmint_engine::beatmap::FORMAT;
use beatmint_engine::{AudioHash, Beatmap, Difficulty, Note, judge_log};
use beatmint_server::chain::{Chain, PlayInfo};
use beatmint_server::config::{ChainConfig, Config};
use beatmint_server::level_limits::LevelLimits;
use beatmint_server::signer::{ScoreSigner, ScoreTicket, claim_digest, digest, log_hash};
use beatmint_server::song_limits::SongLimits;
use beatmint_server::store::Store;
use beatmint_server::{AppState, app};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};
use tower::ServiceExt;

/// Anvil's first well-known test key. Public; never holds real funds.
const HOST_PASSCODE: &str = "let-the-host-in";
const TEST_KEY: &str = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
/// Players, with keys made up for these tests.
const ALICE: Address = address!("0x3942a6666Eb8B02566e067215506eF9de59a0bbF");
const ALICE_KEY: &str = "0x0000000000000000000000000000000000000000000000000000000000a11ce0";
const BOB: Address = address!("0x0376AAc07Ad725E01357B1725B5ceC61aE10473c");
const BOB_KEY: &str = "0x0000000000000000000000000000000000000000000000000000000000000b0b";
const VAULT: Address = address!("0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0");
const CHAIN_TIME: u64 = 1_900_000_000;

/// The song file of the level `beatmap()`.
const SONG: &[u8] = b"the level's song";

/// The test level: its beatmap names `SONG`.
fn beatmap() -> Beatmap {
    beatmap_for(SONG)
}

/// The test level's notes, for another song file.
fn beatmap_for(song: &[u8]) -> Beatmap {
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
        audio_hash: Some(AudioHash::of(song)),
    };
    beatmap.validate().unwrap();
    beatmap
}

/// A run with a person's timing spread.
fn human_log(beatmap: &Beatmap) -> Vec<Value> {
    beatmap
        .notes
        .iter()
        .enumerate()
        .map(|(i, n)| json!({ "tMs": n.t_ms as i32 + [-31, 12, 4, -9, 27, -2, 18][i % 7], "lane": n.lane }))
        .collect()
}

/// What AUTO PLAY produces: every press exactly on its note.
fn auto_log(beatmap: &Beatmap) -> Vec<Value> {
    beatmap
        .notes
        .iter()
        .map(|n| json!({ "tMs": n.t_ms, "lane": n.lane }))
        .collect()
}

/// A player's signature asking for `log` to be scored for one play.
fn claim_signature(key: &str, play_id: u64, level_id: u64, log: &[Value]) -> String {
    let events: Vec<beatmint_engine::InputEvent> =
        serde_json::from_value(Value::Array(log.to_vec())).unwrap_or_default();
    let digest = claim_digest(play_id, level_id, log_hash(&events), 31337, VAULT);
    let signature = key
        .parse::<PrivateKeySigner>()
        .unwrap()
        .sign_hash_sync(&digest)
        .unwrap();
    alloy_primitives::hex::encode_prefixed(signature.as_bytes())
}

struct Harness {
    state: Arc<AppState>,
    hash: String,
}

fn play(player: Address, hash: B256) -> PlayInfo {
    PlayInfo {
        player,
        level_id: 1,
        scored: false,
        round: 1,
        round_open: true,
        beatmap_hash: hash,
        chain_time: CHAIN_TIME,
    }
}

impl Harness {
    fn new(with_chain: bool) -> Harness {
        Harness::build(with_chain, true)
    }

    fn build(with_chain: bool, mock_ai: bool) -> Harness {
        Harness::with_flags(with_chain, mock_ai, false)
    }

    fn with_flags(with_chain: bool, mock_ai: bool, boss_mode: bool) -> Harness {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let dir = std::path::PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!(
            "api-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let hash = B256::from(beatmap().hash());
        let mut plays = HashMap::new();
        plays.insert(1, play(ALICE, hash));
        plays.insert(
            2,
            PlayInfo {
                scored: true,
                ..play(ALICE, hash)
            },
        );
        plays.insert(
            3,
            PlayInfo {
                round_open: false,
                ..play(ALICE, hash)
            },
        );
        plays.insert(
            4,
            PlayInfo {
                level_id: 9,
                ..play(ALICE, hash)
            },
        );
        // A level whose beatmap this server does not hold. It is a level of its own: on a
        // real chain one level has one beatmap hash, and the fixed chain reads a level's hash
        // from its plays.
        plays.insert(
            5,
            PlayInfo {
                level_id: 5,
                ..play(ALICE, B256::repeat_byte(7))
            },
        );
        plays.insert(6, play(ALICE, hash));
        let chain = ChainConfig {
            rpc_url: "http://unused".into(),
            public_rpc_url: "/rpc".into(),
            chain_id: 31337,
            usdt: Address::ZERO,
            levels: Address::ZERO,
            vault: VAULT,
            explorer_url: String::new(),
            tx_type: "auto".into(),
            sponsored: false,
        };
        let state = Arc::new(AppState {
            config: Config {
                port: 0,
                data_dir: dir.clone(),
                web_dir: None,
                audio_opus_kbps: 64,
                ffmpeg: "ffmpeg".into(),
                allow_temporary_token_uri: false,
                public_base_url: "http://test.local".into(),
                score_ttl_seconds: 600,
                mock_ai,
                boss_mode,
                relayer_max_tx_per_minute: 8,
                relayer_max_tx_per_minute_total: 600,
                relayer_low_balance_wei: alloy_primitives::U256::ZERO,
                sponsored_plays_per_guest: 3,
                public_create: true,
                public_song_cooldown_secs: 180,
                public_songs_per_hour: 20,
                public_levels_per_hour: 20,
                public_levels_max_mb: 2048,
                mock_ai_delay_ms: 0,
                mock_ai_compose_delay_ms: 0,
                chain: with_chain.then_some(chain),
            },
            store: Store::new(dir),
            chain: with_chain.then(|| Chain::Fixed(plays)),
            signer: with_chain.then(|| ScoreSigner::from_hex(TEST_KEY).unwrap()),
            relayer: None,
            providers: None,
            announcer: Default::default(),
            raids: Default::default(),
            host: beatmint_server::host::HostGate::new(Some(HOST_PASSCODE.into())),
            minter: None,
            minted: Default::default(),
            scoring: tokio::sync::Mutex::new(()),
            song_limits: SongLimits::new(180, 20),
            level_limits: LevelLimits::new(20, u64::MAX),
            solana: None,
        });
        Harness {
            state,
            hash: beatmap().hash_hex(),
        }
    }

    async fn send(&self, request: Request<Body>) -> (StatusCode, Vec<u8>) {
        let response = app(self.state.clone()).oneshot(request).await.unwrap();
        let status = response.status();
        (
            status,
            response
                .into_body()
                .collect()
                .await
                .unwrap()
                .to_bytes()
                .to_vec(),
        )
    }

    async fn json(&self, method: &str, path: &str, body: Value) -> (StatusCode, Value) {
        let request = Request::builder()
            .method(method)
            .uri(path)
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let (status, bytes) = self.send(request).await;
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    async fn get(&self, path: &str) -> (StatusCode, Vec<u8>) {
        self.send(Request::builder().uri(path).body(Body::empty()).unwrap())
            .await
    }

    async fn upload_level(&self) {
        let path = format!("/api/levels/{}/beatmap", self.hash);
        let (status, _) = self
            .json(
                "PUT",
                &path,
                json!({ "title": "Test Level", "beatmap": beatmap() }),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
    }

    /// Stores the test level's notes made for `song`, a level of its own; returns its hash.
    async fn upload_level_for(&self, song: &[u8]) -> String {
        let level = beatmap_for(song);
        let hash = level.hash_hex();
        let path = format!("/api/levels/{hash}/beatmap");
        let (status, _) = self
            .json(
                "PUT",
                &path,
                json!({ "title": "Test Level", "beatmap": level }),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        hash
    }

    /// Asks for a score the way the browser does: signed by `player`'s own key.
    async fn score(
        &self,
        play_id: u64,
        player: Address,
        log: Vec<Value>,
        extra: Value,
    ) -> (StatusCode, Value) {
        let key = if player == ALICE { ALICE_KEY } else { BOB_KEY };
        self.score_signed_by(key, play_id, 1, player, log, extra)
            .await
    }

    /// The same, with the request signed by whichever key the test chooses.
    async fn score_signed_by(
        &self,
        key: &str,
        play_id: u64,
        level_id: u64,
        player: Address,
        log: Vec<Value>,
        extra: Value,
    ) -> (StatusCode, Value) {
        let signature = claim_signature(key, play_id, level_id, &log);
        let mut body = json!({ "playId": play_id, "levelId": level_id, "player": player, "inputLog": log, "playerSignature": signature });
        for (key, value) in extra.as_object().into_iter().flatten() {
            body[key] = value.clone();
        }
        self.json("POST", "/api/scores", body).await
    }
}

#[tokio::test]
async fn level_upload_round_trip() {
    let h = Harness::new(true);
    let base = format!("/api/levels/{}", h.hash);

    let (status, body) = h
        .json(
            "PUT",
            &format!("{base}/beatmap"),
            json!({ "title": "  Neon\u{7} Run  ", "prompt": " synthwave\u{7} night drive ", "beatmap": beatmap() }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body["tokenUri"],
        format!("http://test.local{base}/metadata.json")
    );

    let (status, bytes) = h.get(&format!("{base}/beatmap.json")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        serde_json::from_slice::<Beatmap>(&bytes).unwrap(),
        beatmap()
    );

    let (status, _) = h.get(&format!("{base}/audio")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let upload = |kind: &'static str, body: &'static [u8]| {
        Request::builder()
            .method("PUT")
            .uri(format!("{base}/audio"))
            .header("content-type", kind)
            .body(Body::from(body))
            .unwrap()
    };
    assert_eq!(
        h.send(upload("text/html", b"<script>")).await.0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        h.send(upload("audio/mpeg", b"")).await.0,
        StatusCode::BAD_REQUEST
    );
    // Any file but the one the beatmap names is refused, before and after the song is stored.
    let (status, body) = h.send(upload("audio/mpeg", b"another song")).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["error"],
        "audio_mismatch"
    );
    let (status, _) = h.get(&format!("{base}/audio")).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "nothing was stored");
    assert_eq!(
        h.send(upload("audio/mpeg", SONG)).await.0,
        StatusCode::NO_CONTENT
    );
    // The same file again (a retry) is fine; another cannot replace it.
    assert_eq!(
        h.send(upload("audio/wav", SONG)).await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        h.send(upload("audio/wav", b"another song")).await.0,
        StatusCode::BAD_REQUEST
    );
    let (status, bytes) = h.get(&format!("{base}/audio")).await;
    assert_eq!((status, bytes.as_slice()), (StatusCode::OK, SONG));
    assert_eq!(
        h.state
            .store
            .meta(&h.hash)
            .await
            .unwrap()
            .unwrap()
            .audio_type
            .as_deref(),
        Some("audio/mpeg"),
        "the type of the first upload stays too"
    );

    let (_, bytes) = h.get(&format!("{base}/metadata.json")).await;
    let meta: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(meta["name"], "Neon Run");
    assert_eq!(meta["prompt"], "synthwave night drive");
    assert!(
        meta["description"]
            .as_str()
            .unwrap()
            .ends_with("synthwave night drive")
    );
    assert_eq!(meta["beatmap_hash"], h.hash);
    assert_eq!(
        meta["animation_url"],
        format!("http://test.local{base}/audio")
    );
}

#[tokio::test]
async fn level_upload_rejects_bad_input() {
    let h = Harness::new(true);
    let wrong = format!("/api/levels/0x{}/beatmap", "ab".repeat(32));
    let (status, body) = h
        .json("PUT", &wrong, json!({ "title": "x", "beatmap": beatmap() }))
        .await;
    assert_eq!(
        (status, body["error"].as_str()),
        (StatusCode::BAD_REQUEST, Some("hash_mismatch"))
    );

    for path in [
        "/api/levels/..%2F..%2Fetc/beatmap",
        "/api/levels/0xABC/beatmap",
        "/api/levels/nothex/beatmap",
    ] {
        let (status, body) = h
            .json("PUT", path, json!({ "title": "x", "beatmap": beatmap() }))
            .await;
        assert_eq!(
            (status, body["error"].as_str()),
            (StatusCode::BAD_REQUEST, Some("bad_hash")),
            "{path}"
        );
    }

    let own = format!("/api/levels/{}/beatmap", h.hash);
    let (status, body) = h
        .json("PUT", &own, json!({ "title": "   ", "beatmap": beatmap() }))
        .await;
    assert_eq!(
        (status, body["error"].as_str()),
        (StatusCode::BAD_REQUEST, Some("bad_title"))
    );

    let audio = Request::builder()
        .method("PUT")
        .uri(format!("/api/levels/{}/audio", h.hash))
        .header("content-type", "audio/mpeg")
        .body(Body::from("x"))
        .unwrap();
    assert_eq!(
        h.send(audio).await.0,
        StatusCode::NOT_FOUND,
        "audio needs its beatmap first"
    );
}

#[tokio::test]
async fn a_real_run_gets_a_signature_the_contract_would_accept() {
    let h = Harness::new(true);
    h.upload_level().await;
    let (status, body) = h.score(1, ALICE, human_log(&beatmap()), json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");

    // The score is the engine's, not anything the browser said.
    let events: Vec<beatmint_engine::InputEvent> =
        serde_json::from_value(Value::Array(human_log(&beatmap()))).unwrap();
    let expected = judge_log(&beatmap(), &events).unwrap();
    assert_eq!(body["score"], expected.score);
    assert_eq!(body["summary"]["perfect"], expected.perfect);
    assert_eq!(body["deadline"], CHAIN_TIME + 600);

    let ticket = ScoreTicket {
        play_id: 1,
        player: ALICE,
        level_id: 1,
        score: u64::from(expected.score),
        deadline: CHAIN_TIME + 600,
    };
    let raw = alloy_primitives::hex::decode(body["signature"].as_str().unwrap()).unwrap();
    assert_eq!(raw.len(), 65);
    let recovered = Signature::from_raw(&raw)
        .unwrap()
        .recover_address_from_prehash(&digest(&ticket, 31337, VAULT))
        .unwrap();
    assert_eq!(
        recovered,
        ScoreSigner::from_hex(TEST_KEY).unwrap().address()
    );
}

#[tokio::test]
async fn auto_play_and_debug_runs_are_refused_by_flag() {
    let h = Harness::new(true);
    h.upload_level().await;
    for flag in ["auto", "debug"] {
        // Even with a perfectly human-looking log.
        let (status, body) = h
            .score(1, ALICE, human_log(&beatmap()), json!({ flag: true }))
            .await;
        assert_eq!(
            (status, body["error"].as_str()),
            (StatusCode::UNPROCESSABLE_ENTITY, Some("not_a_real_play")),
            "{flag}"
        );
        assert!(body.get("signature").is_none());
    }
    // Refusing did not use the play up.
    assert_eq!(
        h.score(1, ALICE, human_log(&beatmap()), json!({})).await.0,
        StatusCode::OK
    );
}

#[tokio::test]
async fn auto_play_is_refused_from_the_input_log_even_without_the_flag() {
    let h = Harness::new(true);
    h.upload_level().await;
    let (status, body) = h
        .score(1, ALICE, auto_log(&beatmap()), json!({ "auto": false }))
        .await;
    assert_eq!(
        (status, body["error"].as_str()),
        (StatusCode::UNPROCESSABLE_ENTITY, Some("not_a_real_play"))
    );
    let (status, body) = h.score(1, ALICE, auto_log(&beatmap()), json!({})).await;
    assert_eq!(
        (status, body["error"].as_str()),
        (StatusCode::UNPROCESSABLE_ENTITY, Some("not_a_real_play"))
    );
}

#[tokio::test]
async fn one_paid_play_signs_one_run() {
    let h = Harness::new(true);
    h.upload_level().await;
    let (_, first) = h.score(1, ALICE, human_log(&beatmap()), json!({})).await;

    // Asking again with the same run is fine (a retry after a dropped reply).
    let (status, again) = h.score(1, ALICE, human_log(&beatmap()), json!({})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(again["score"], first["score"]);

    // A better second attempt on the same payment is not.
    let mut better = human_log(&beatmap());
    better[0]["tMs"] = json!(1000);
    let (status, body) = h.score(1, ALICE, better, json!({})).await;
    assert_eq!(
        (status, body["error"].as_str()),
        (StatusCode::CONFLICT, Some("play_already_used"))
    );

    // Another play is unaffected.
    assert_eq!(
        h.score(6, ALICE, human_log(&beatmap()), json!({})).await.0,
        StatusCode::OK
    );
}

#[tokio::test]
async fn only_the_player_who_paid_can_have_a_play_scored() {
    let h = Harness::new(true);
    h.upload_level().await;
    let denied = (StatusCode::FORBIDDEN, Some("bad_player_signature"));
    let log = human_log(&beatmap());

    // Someone else names Alice as the player but can only sign with their own key.
    let mut bad_run = log.clone();
    bad_run.truncate(3);
    let (status, body) = h
        .score_signed_by(BOB_KEY, 1, 1, ALICE, bad_run, json!({}))
        .await;
    assert_eq!((status, body["error"].as_str()), denied);

    // No signature, or one that is not a signature at all.
    for signature in [json!(null), json!(""), json!("0x1234"), json!("hello")] {
        let mut body = json!({ "playId": 1, "levelId": 1, "player": ALICE, "inputLog": log });
        if !signature.is_null() {
            body["playerSignature"] = signature;
        }
        let (status, body) = h.json("POST", "/api/scores", body).await;
        assert_eq!((status, body["error"].as_str()), denied);
    }

    // Alice's signature for one run cannot be moved to another run, play or level.
    let alice_signed = claim_signature(ALICE_KEY, 1, 1, &log);
    let mut worse = log.clone();
    worse.truncate(3);
    for (play_id, level_id, run) in [(1, 1, worse), (6, 1, log.clone()), (1, 2, log.clone())] {
        let body = json!({ "playId": play_id, "levelId": level_id, "player": ALICE, "inputLog": run, "playerSignature": alice_signed });
        let (status, body) = h.json("POST", "/api/scores", body).await;
        assert_eq!((status, body["error"].as_str()), denied);
    }

    // Signing as yourself for a play someone else paid for gets past the signature, not the chain.
    let (status, body) = h
        .score_signed_by(BOB_KEY, 1, 1, BOB, log.clone(), json!({}))
        .await;
    assert_eq!(
        (status, body["error"].as_str()),
        (StatusCode::FORBIDDEN, Some("not_your_play"))
    );

    // None of that used the play up: Alice's real run is still scored.
    let (status, body) = h.score(1, ALICE, log, json!({})).await;
    assert_eq!(status, StatusCode::OK, "{body}");
}

#[tokio::test]
async fn plays_that_cannot_be_scored_are_refused_with_a_reason() {
    let h = Harness::new(true);
    h.upload_level().await;
    let log = || human_log(&beatmap());
    let cases = [
        (1, BOB, StatusCode::FORBIDDEN, "not_your_play"),
        (99, ALICE, StatusCode::NOT_FOUND, "unknown_play"),
        (2, ALICE, StatusCode::CONFLICT, "already_scored"),
        (3, ALICE, StatusCode::CONFLICT, "round_over"),
        (4, ALICE, StatusCode::BAD_REQUEST, "wrong_level"),
        (5, ALICE, StatusCode::NOT_FOUND, "unknown_level"),
    ];
    for (play_id, player, expected, code) in cases {
        // Play 5 is a play of level 5, whose beatmap this server never received.
        let level_id = if play_id == 5 { 5 } else { 1 };
        let key = if player == ALICE { ALICE_KEY } else { BOB_KEY };
        let (status, body) = h
            .score_signed_by(key, play_id, level_id, player, log(), json!({}))
            .await;
        assert_eq!(
            (status, body["error"].as_str()),
            (expected, Some(code)),
            "play {play_id}"
        );
        assert!(body["message"].as_str().is_some_and(|m| !m.is_empty()));
    }
}

#[tokio::test]
async fn malformed_input_logs_are_refused() {
    let h = Harness::new(true);
    h.upload_level().await;
    let backwards = vec![
        json!({ "tMs": 2000, "lane": 0 }),
        json!({ "tMs": 1000, "lane": 0 }),
    ];
    let (status, body) = h.score(1, ALICE, backwards, json!({})).await;
    assert_eq!(
        (status, body["error"].as_str()),
        (StatusCode::UNPROCESSABLE_ENTITY, Some("bad_input_log"))
    );

    let flood = vec![json!({ "tMs": 0, "lane": 0 }); 40 * 10 + 1001];
    let (status, body) = h.score(1, ALICE, flood, json!({})).await;
    assert_eq!(
        (status, body["error"].as_str()),
        (StatusCode::UNPROCESSABLE_ENTITY, Some("bad_input_log"))
    );

    let (status, _) = h
        .score(1, ALICE, vec![json!({ "tMs": 0, "lane": 9 })], json!({}))
        .await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
}

#[tokio::test]
async fn without_contracts_the_server_says_so() {
    let h = Harness::new(false);
    let (status, body) = h.score(1, ALICE, vec![], json!({})).await;
    assert_eq!(
        (status, body["error"].as_str()),
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Some("chain_not_configured")
        )
    );

    let (status, bytes) = h.get("/api/config").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap()["chain"],
        Value::Null
    );
}

#[tokio::test]
async fn boss_mode_is_off_unless_the_server_was_started_with_it() {
    let (_, bytes) = Harness::new(true).get("/api/config").await;
    let config: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(config["bossMode"], false);

    let (_, bytes) = Harness::with_flags(true, true, true)
        .get("/api/config")
        .await;
    let config: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(config["bossMode"], true);
}

#[tokio::test]
async fn a_boss_level_with_a_rage_phase_is_stored_under_its_own_hash() {
    let h = Harness::new(true);
    let mut level = beatmap();
    level.rage = Some(beatmint_engine::Section {
        start_ms: 8000,
        end_ms: 16_000,
    });
    let hash = level.hash_hex();
    assert_ne!(hash, h.hash, "the rage phase is part of the hash");
    let body = json!({"title": "Boss level", "beatmap": level});
    let (status, _) = h
        .json("PUT", &format!("/api/levels/{hash}/beatmap"), body.clone())
        .await;
    assert_eq!(status, StatusCode::OK);
    // Under the hash of the same notes without the rage phase it is refused.
    let (status, _) = h
        .json("PUT", &format!("/api/levels/{}/beatmap", h.hash), body)
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (status, bytes) = h.get(&format!("/api/levels/{hash}/beatmap.json")).await;
    assert_eq!(status, StatusCode::OK);
    let stored: Beatmap = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(stored, level);
    assert_eq!(stored.hash_hex(), hash);
}

#[tokio::test]
async fn config_exposes_addresses_but_no_key() {
    let h = Harness::new(true);
    let (_, bytes) = h.get("/api/config").await;
    let text = String::from_utf8(bytes).unwrap();
    let config: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(config["chain"]["chainId"], 31337);
    assert_eq!(config["chain"]["txType"], "auto");
    assert_eq!(
        config["chain"]["rpcUrl"], "/rpc",
        "browsers get the public RPC address"
    );
    assert_eq!(
        config["chain"]["scoreSigner"],
        "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"
    );
    assert!(!text.contains(&TEST_KEY[2..]));
}

/// The events of a finished server-sent stream, as (event name, data).
fn events(bytes: &[u8]) -> Vec<(String, Value)> {
    String::from_utf8_lossy(bytes)
        .split("\n\n")
        .filter(|block| !block.trim().is_empty())
        .map(|block| {
            let field = |name: &str| {
                block
                    .lines()
                    .find_map(|line| line.strip_prefix(name))
                    .unwrap_or("")
                    .trim()
                    .to_string()
            };
            (
                field("event:"),
                serde_json::from_str(&field("data:")).unwrap_or(Value::Null),
            )
        })
        .collect()
}

/// Asks for a song from the home screen. Each call is another player, from an address of
/// their own, so the limits on one player do not come into it.
async fn make_song(h: &Harness, prompt: &str) -> (StatusCode, Vec<(String, Value)>) {
    static NEXT: AtomicU32 = AtomicU32::new(1);
    let n = NEXT.fetch_add(1, Ordering::Relaxed);
    let ip = format!("192.0.2.{}", n % 250 + 1);
    let (status, bytes) = song_from(h, &ip, json!({ "prompt": prompt })).await;
    (status, events(&bytes))
}

/// `POST /api/songs` from the player at `ip`, as a tunnel reports them.
async fn song_from(h: &Harness, ip: &str, body: Value) -> (StatusCode, Vec<u8>) {
    let request = Request::builder()
        .method("POST")
        .uri("/api/songs")
        .header("content-type", "application/json")
        .header("cf-connecting-ip", ip)
        .body(Body::from(body.to_string()))
        .unwrap();
    h.send(request).await
}

/// The same, read as the refusal it is expected to be: the status and the JSON body.
async fn refused_song(h: &Harness, ip: &str, body: Value) -> (StatusCode, Value) {
    let (status, bytes) = song_from(h, ip, body).await;
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

/// The harness with other limits on players' songs.
fn with_song_limits(mut h: Harness, cooldown_secs: u64, per_hour: usize) -> Harness {
    Arc::get_mut(&mut h.state).unwrap().song_limits = SongLimits::new(cooldown_secs, per_hour);
    h
}

#[tokio::test]
async fn one_player_asking_again_is_told_how_long_to_wait() {
    let h = Harness::new(false);
    let alice = json!(ALICE);
    let ip = "198.51.100.20";
    let (status, first) =
        song_from(&h, ip, json!({ "prompt": "first song", "player": alice })).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(events(&first).last().unwrap().0, "done");

    // Straight away again, from the same address: refused before anything is made.
    let request = Request::builder()
        .method("POST")
        .uri("/api/songs")
        .header("content-type", "application/json")
        .header("cf-connecting-ip", ip)
        .body(Body::from(json!({ "prompt": "second song" }).to_string()))
        .unwrap();
    let response = app(h.state.clone()).oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    let retry_after: u64 = response.headers()["retry-after"]
        .to_str()
        .unwrap()
        .parse()
        .unwrap();
    let reply: Value =
        serde_json::from_slice(&response.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(reply["error"], "song_cooldown");
    let seconds = reply["retryAfterSeconds"].as_u64().unwrap();
    assert!((170..=180).contains(&seconds), "{seconds}");
    assert_eq!(retry_after, seconds);
    let id = beatmint_server::ai::song_id("second song");
    assert_eq!(
        h.get(&format!("/api/songs/{id}/audio")).await.0,
        StatusCode::NOT_FOUND,
        "the refused song was not made"
    );

    // The same guest wallet from another network is the same player.
    let (status, reply) = refused_song(
        &h,
        "198.51.100.21",
        json!({ "prompt": "third song", "player": alice }),
    )
    .await;
    assert_eq!(
        (status, reply["error"].as_str()),
        (StatusCode::TOO_MANY_REQUESTS, Some("song_cooldown"))
    );
    // Someone else is not held up by them, and a wallet that is not one is just ignored.
    let (status, _) = song_from(
        &h,
        "198.51.100.22",
        json!({ "prompt": "third song", "player": "not a wallet" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    // A song that already exists costs nothing: the waiting player gets it at once.
    let (status, again) = song_from(&h, ip, json!({ "prompt": "First  SONG" })).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(events(&again)[0].1["cached"], true);
}

#[tokio::test]
async fn players_from_many_addresses_share_the_hours_songs() {
    let h = with_song_limits(Harness::new(false), 180, 3);
    for n in 0..3 {
        let (status, _) = song_from(
            &h,
            &format!("203.0.113.{n}"),
            json!({ "prompt": format!("song number {n}") }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "song {n}");
    }
    for n in 3..6 {
        let (status, reply) = refused_song(
            &h,
            &format!("203.0.113.{n}"),
            json!({ "prompt": format!("song number {n}") }),
        )
        .await;
        assert_eq!(
            (status, reply["error"].as_str()),
            (StatusCode::TOO_MANY_REQUESTS, Some("songs_full")),
            "song {n}"
        );
        let seconds = reply["retryAfterSeconds"].as_u64().unwrap();
        assert!((3590..=3600).contains(&seconds), "{seconds}");
        let id = beatmint_server::ai::song_id(&format!("song number {n}"));
        assert_eq!(
            h.get(&format!("/api/songs/{id}/audio")).await.0,
            StatusCode::NOT_FOUND
        );
    }
    // The songs that were made can still be fetched by anyone.
    let (status, again) = song_from(&h, "203.0.113.9", json!({ "prompt": "song number 1" })).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(events(&again)[0].1["cached"], true);
}

#[tokio::test]
async fn the_host_is_not_limited_and_does_not_use_up_the_players_songs() {
    let h = with_song_limits(Harness::new(false), 180, 1);
    let host = "198.51.100.30";
    for n in 0..4 {
        let (status, _) = host_request(
            &h,
            "/api/host/songs",
            host,
            Some(HOST_PASSCODE),
            json!({ "prompt": format!("host song {n}") }),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "host song {n}");
        let id = beatmint_server::ai::song_id(&format!("host song {n}"));
        assert_eq!(
            h.get(&format!("/api/songs/{id}/audio")).await.0,
            StatusCode::OK
        );
    }
    // The hour's one song for players is still there, even from the host's own address.
    let (status, _) = song_from(&h, host, json!({ "prompt": "a player's song" })).await;
    assert_eq!(status, StatusCode::OK);
    let (status, reply) = refused_song(&h, "198.51.100.31", json!({ "prompt": "one more" })).await;
    assert_eq!(
        (status, reply["error"].as_str()),
        (StatusCode::TOO_MANY_REQUESTS, Some("songs_full"))
    );
    // And the host goes on making songs after players have used theirs up.
    let (status, _) = host_request(
        &h,
        "/api/host/songs",
        host,
        Some(HOST_PASSCODE),
        json!({ "prompt": "host song after the limit" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn with_public_create_off_only_the_host_makes_songs() {
    let mut h = Harness::new(false);
    let (_, config) = h.json("GET", "/api/config", json!({})).await;
    assert_eq!(config["publicCreate"], true);
    Arc::get_mut(&mut h.state).unwrap().config.public_create = false;
    let (_, config) = h.json("GET", "/api/config", json!({})).await;
    assert_eq!(config["publicCreate"], false);

    for prompt in ["a song from the home screen", ""] {
        let (status, reply) = refused_song(&h, "198.51.100.40", json!({ "prompt": prompt })).await;
        assert_eq!(
            (status, reply["error"].as_str()),
            (StatusCode::FORBIDDEN, Some("public_create_off")),
            "prompt {prompt:?}"
        );
    }
    let id = beatmint_server::ai::song_id("a song from the home screen");
    assert_eq!(
        h.get(&format!("/api/songs/{id}/audio")).await.0,
        StatusCode::NOT_FOUND
    );
    let (status, _) = host_request(
        &h,
        "/api/host/songs",
        "198.51.100.41",
        Some(HOST_PASSCODE),
        json!({ "prompt": "a song from the host screen" }),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn a_prompt_that_says_too_little_is_refused_before_it_counts() {
    let h = Harness::new(false);
    let ip = "198.51.100.50";
    for prompt in ["", "  ", "a", "ab", " ก ", "กี่"] {
        let (status, reply) = refused_song(&h, ip, json!({ "prompt": prompt })).await;
        assert_eq!(
            (status, reply["error"].as_str()),
            (StatusCode::BAD_REQUEST, Some("bad_prompt")),
            "prompt {prompt:?}"
        );
        let (status, _) = host_request(
            &h,
            "/api/host/songs",
            ip,
            Some(HOST_PASSCODE),
            json!({ "prompt": prompt }),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "host, prompt {prompt:?}");
    }
    // None of those used the player's turn; three letters are enough.
    for (ip, prompt) in [(ip, "edm"), ("198.51.100.51", "หมอลำ")] {
        let (status, _) = song_from(&h, ip, json!({ "prompt": prompt })).await;
        assert_eq!(status, StatusCode::OK, "prompt {prompt:?}");
    }
}

#[tokio::test]
async fn a_song_that_could_not_be_made_does_not_start_the_players_wait() {
    let mut h = Harness::build(false, false);
    let providers = beatmint_server::providers::Providers::at(&fake_services(500).await);
    Arc::get_mut(&mut h.state).unwrap().providers = Some(providers);
    let ip = "198.51.100.60";
    for prompt in ["a song that fails", "another that fails"] {
        let (status, stream) = song_from(&h, ip, json!({ "prompt": prompt })).await;
        assert_eq!(status, StatusCode::OK, "{prompt}: not told to wait");
        assert_eq!(events(&stream).last().unwrap().0, "failed");
    }
}

#[tokio::test]
async fn a_song_from_the_host_screen_is_composed_before_a_players_that_queued_first() {
    use beatmint_server::gate::{Gate, Priority};
    // A music service that notes the order it is asked in, and a language model that is
    // out, so each brief quotes the words of whoever asked.
    let asked = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let noting = asked.clone();
    let router = axum::Router::new()
        .route(
            "/v1/messages",
            axum::routing::post(|| async { StatusCode::BAD_REQUEST }),
        )
        .route(
            "/v1/music",
            axum::routing::post(move |axum::Json(body): axum::Json<Value>| async move {
                let brief = body["prompt"].as_str().unwrap_or("").to_string();
                noting.lock().unwrap().push(brief);
                let mut mp3 = b"ID3".to_vec();
                mp3.resize(5000, 0);
                mp3
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });

    let mut h = Harness::build(false, false);
    let gate = Gate::new(1);
    let providers = beatmint_server::providers::Providers::at(&url).with_gate(gate.clone());
    Arc::get_mut(&mut h.state).unwrap().providers = Some(providers);
    let h = Arc::new(h);
    // The one place at ElevenLabs is taken, so every song has to queue.
    let busy = gate.enter(Priority::Show).await.unwrap();
    let pause = || tokio::time::sleep(std::time::Duration::from_millis(300));
    let mut waiting = Vec::new();
    for (path, prompt) in [
        ("/api/songs", "polka for the first player"),
        ("/api/songs", "tango for the second player"),
        ("/api/host/songs", "waltz for the whole room"),
    ] {
        let h = h.clone();
        waiting.push(tokio::spawn(async move {
            let request = Request::builder()
                .method("POST")
                .uri(path)
                .header("content-type", "application/json")
                .header(
                    "cf-connecting-ip",
                    format!("198.51.100.{}", 70 + prompt.len()),
                )
                .header("x-host-passcode", HOST_PASSCODE)
                .body(Body::from(json!({ "prompt": prompt }).to_string()))
                .unwrap();
            let (status, bytes) = h.send(request).await;
            (status, events(&bytes).last().unwrap().0.clone())
        }));
        pause().await;
    }
    assert!(asked.lock().unwrap().is_empty(), "all three are queued");
    drop(busy);
    for song in waiting {
        assert_eq!(song.await.unwrap(), (StatusCode::OK, "done".to_string()));
    }
    let asked = asked.lock().unwrap();
    let order: Vec<&str> = ["polka", "tango", "waltz"]
        .into_iter()
        .map(|word| (asked.iter().position(|brief| brief.contains(word)), word))
        .collect::<std::collections::BTreeMap<_, _>>()
        .into_values()
        .collect();
    assert_eq!(order, ["waltz", "polka", "tango"], "{asked:?}");
}

#[tokio::test]
async fn a_prompt_becomes_a_song_with_each_stage_reported() {
    let h = Harness::new(false);
    let (status, stream) = make_song(&h, "  fast edm   night drive ").await;
    assert_eq!(status, StatusCode::OK);
    let names: Vec<&str> = stream.iter().map(|(name, _)| name.as_str()).collect();
    assert_eq!(names, ["status", "status", "done"]);
    assert_eq!(stream[0].1["stage"], "planning");
    assert_eq!(stream[1].1["stage"], "composing");
    assert!(
        stream[1].1["musicPrompt"]
            .as_str()
            .unwrap()
            .contains("fast edm night drive"),
        "the composing stage shows what the music service was asked for"
    );
    let done = &stream[2].1;
    assert_eq!(done["cached"], false);
    assert_eq!(done["plan"]["title"], "fast edm night drive");
    assert_eq!(done["plan"]["mock"], true);
    assert_eq!(done["plan"]["difficulty"], "normal");

    let (status, wav) = h.get(done["audioUrl"].as_str().unwrap()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(&wav[..4], b"RIFF");

    // Asking again, even with other spacing and case, is answered from the cache.
    let (_, again) = make_song(&h, "Fast EDM night drive").await;
    assert_eq!(again.len(), 1);
    assert_eq!(again[0].0, "done");
    assert_eq!(again[0].1["cached"], true);
    assert_eq!(again[0].1["plan"], done["plan"]);
}

#[tokio::test]
async fn bad_song_requests_are_refused() {
    let h = Harness::new(false);
    for prompt in ["", "   ", "xy", &"x".repeat(301)] {
        let (status, _) = make_song(&h, prompt).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "prompt {prompt:?}");
    }
    for id in ["nope", "..%2F..%2Fsecret", &"A".repeat(32)] {
        let (status, _) = h.get(&format!("/api/songs/{id}/audio")).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "id {id}");
    }
    let (status, _) = h.get(&format!("/api/songs/{}/audio", "0".repeat(32))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn commentary_describes_the_run() {
    let h = Harness::new(false);
    let summary = judge_log(&beatmap(), &[]).unwrap();
    let body = json!({ "title": "Test Level", "summary": summary });
    let (status, reply) = h.json("POST", "/api/commentary", body).await;
    assert_eq!(status, StatusCode::OK);
    assert!(reply["text"].as_str().unwrap().contains("Test Level"));
    assert_eq!(reply["audioUrl"], Value::Null);
    assert_eq!(reply["mock"], true);
}

/// Stand-ins for Claude and ElevenLabs on a local port. `music_status` is what the music
/// service answers with.
async fn fake_services(music_status: u16) -> String {
    fake_services_with(200, music_status).await
}

/// Stand-ins for Claude and ElevenLabs. `claude_status` other than 200 is a Claude that
/// refuses every request, the way an account without credit does. The music that comes back
/// carries the brief it was asked for, so a test can see what reached the music service.
/// `music_status` 422 is a music service that refuses any brief quoting the player's words
/// and accepts the rest; any other status is its answer to everything.
async fn fake_services_with(claude_status: u16, music_status: u16) -> String {
    fake_services_counted(claude_status, music_status, Arc::default()).await
}

/// The same, counting in `paid` every request that writes a boss or records a voice.
async fn fake_services_counted(
    claude_status: u16,
    music_status: u16,
    paid: Arc<AtomicU32>,
) -> String {
    use axum::routing::post;
    let (boss_paid, voice_paid) = (paid.clone(), paid);
    let plan = json!({ "music_prompt": "Instrumental synthwave, 150 BPM, punchy drums", "title": "Night Drive", "bpm": 150, "difficulty": "normal" });
    let messages = move |axum::Json(body): axum::Json<Value>| async move {
        let wants_a_line =
            body["output_config"]["format"]["schema"]["properties"]["line"].is_object();
        let wants_a_boss =
            body["output_config"]["format"]["schema"]["properties"]["opening"].is_object();
        // A boss level asks for the plan and the boss in one request.
        let wants_a_level =
            body["output_config"]["format"]["schema"]["properties"]["plan"].is_object();
        let boss = json!({
            "name": "ดีเจนีออนตาเดียว", "personality": "ดีเจจอมโอ้อวดแห่งถนนกลางคืน", "opening": "ขึ้นรถมาเลย ดูซิว่าจะตามจังหวะข้าทันไหม", "half": "เฮ้ย น้ำมันเหลือครึ่งถังแล้ว", "victory": "ข้าเข้าเส้นชัยก่อน ไว้มาแข่งใหม่นะ", "defeat": "ยอมแล้ว นิ้วพวกเจ้าเร็วกว่ารถข้าอีก",
            "angry_form": { "name": "ดีเจนีออนเทอร์โบ", "personality": "กลับมาพร้อมเครื่องยนต์ที่แรงกว่าเดิม", "opening": "เติมไนตรัสแล้ว คราวนี้ไม่เบรกให้ใคร", "half": "ยางเริ่มสึกแล้ว พวกเจ้าตามมาติดเลย", "victory": "เทอร์โบชนะขาด ไปอุ่นเครื่องมาใหม่นะ", "defeat": "เครื่องดับอีกแล้ว แต่ข้ายังมีอีกร่าง" },
            "final_form": { "name": "จักรพรรดินีออน", "personality": "ราชาแห่งถนนกลางคืนที่สวมมงกุฎไฟ", "opening": "ถนนทั้งเมืองเป็นของข้า ลองแซงดูสิ", "half": "มงกุฎไฟเริ่มกะพริบแล้ว ไม่จริงน่า", "victory": "ข้ายังครองถนน ไว้มาท้าใหม่นะ", "defeat": "ทั้งห้องชนะทุกร่าง ถนนนี้เป็นของพวกเจ้า" }
        });
        let text = if wants_a_line {
            json!({ "line": "นิ้วไวมาก อีกนิดเดียวขึ้นแท่น" }).to_string()
        } else if wants_a_level {
            boss_paid.fetch_add(1, Ordering::Relaxed);
            json!({ "plan": plan, "boss": boss }).to_string()
        } else if wants_a_boss {
            boss_paid.fetch_add(1, Ordering::Relaxed);
            boss.to_string()
        } else {
            plan.to_string()
        };
        if claude_status != 200 {
            let error = json!({ "type": "error", "error": { "type": "invalid_request_error", "message": "Your credit balance is too low to access the Anthropic API." } });
            return (
                StatusCode::from_u16(claude_status).unwrap(),
                axum::Json(error),
            );
        }
        (
            StatusCode::OK,
            axum::Json(
                json!({ "stop_reason": "end_turn", "content": [{ "type": "text", "text": text }] }),
            ),
        )
    };
    let router = axum::Router::new()
        .route("/v1/messages", post(messages))
        .route(
            "/v1/text-to-speech/{voice}",
            post(move || async move {
                voice_paid.fetch_add(1, Ordering::Relaxed);
                // Slow enough that the request for the audio arrives while it is being made.
                tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                let mut mp3 = b"ID3voice".to_vec();
                mp3.resize(3000, 0);
                mp3
            }),
        )
        .route(
            "/v1/music",
            post(move |axum::Json(body): axum::Json<Value>| async move {
                let mut mp3 = b"ID3".to_vec();
                mp3.extend_from_slice(body["prompt"].as_str().unwrap_or("").as_bytes());
                mp3.resize(5000, 0);
                let quotes = body["prompt"]
                    .as_str()
                    .is_some_and(|p| p.contains("listener asked for"));
                let status = if music_status == 422 && !quotes {
                    200
                } else {
                    music_status
                };
                (StatusCode::from_u16(status).unwrap(), mp3)
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    url
}

#[tokio::test]
async fn with_keys_the_song_comes_from_the_real_services() {
    let mut h = Harness::build(false, false);
    let providers = beatmint_server::providers::Providers::at(&fake_services(200).await);
    Arc::get_mut(&mut h.state).unwrap().providers = Some(providers);
    let (_, config) = h.json("GET", "/api/config", json!({})).await;
    assert_eq!(config["ai"], "live");

    let (status, stream) = make_song(&h, "synthwave night drive").await;
    assert_eq!(status, StatusCode::OK);
    let names: Vec<&str> = stream.iter().map(|(name, _)| name.as_str()).collect();
    assert_eq!(names, ["status", "status", "done"]);
    assert_eq!(
        stream[1].1["musicPrompt"],
        "Instrumental synthwave, 150 BPM, punchy drums"
    );
    let done = &stream[2].1;
    assert_eq!(done["plan"]["title"], "Night Drive");
    assert_eq!(done["plan"]["mock"], false);
    let request = Request::builder()
        .uri(done["audioUrl"].as_str().unwrap())
        .body(Body::empty())
        .unwrap();
    let response = app(h.state.clone()).oneshot(request).await.unwrap();
    assert_eq!(response.headers()["content-type"], "audio/mpeg");
    let mp3 = response.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(&mp3[..3], b"ID3");
    // The second request costs nothing: it is answered from the cache.
    let (_, again) = make_song(&h, "Synthwave night drive").await;
    assert_eq!(again[0].1["cached"], true);
}

#[tokio::test]
async fn without_claude_the_level_is_still_made_from_the_built_in_rewrite() {
    let mut h = Harness::build(false, false);
    let services = fake_services_with(400, 200).await;
    Arc::get_mut(&mut h.state).unwrap().providers =
        Some(beatmint_server::providers::Providers::at(&services));
    let (status, stream) = make_song(&h, "synthwave ขับรถกลางคืน เร็ว มันส์").await;
    assert_eq!(status, StatusCode::OK);
    let names: Vec<&str> = stream.iter().map(|(name, _)| name.as_str()).collect();
    assert_eq!(names, ["status", "status", "done"]);
    assert_eq!(stream[1].1["fallback"], true);
    let plan = &stream[2].1["plan"];
    assert_eq!(plan["fallback"], true);
    assert_eq!(plan["mock"], false);
    assert_eq!(plan["bpm"], 140);
    let brief = plan["musicPrompt"].as_str().unwrap();
    assert!(brief.starts_with("Instrumental synthwave"), "{brief}");
    // The music service was asked for exactly that brief, and its song is kept.
    let (status, mp3) = h.get(stream[2].1["audioUrl"].as_str().unwrap()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(&mp3[3..3 + brief.len()], brief.as_bytes());
}

#[tokio::test]
async fn a_refused_fallback_brief_is_tried_once_more_without_the_players_words() {
    let mut h = Harness::build(false, false);
    let services = fake_services_with(400, 422).await;
    Arc::get_mut(&mut h.state).unwrap().providers =
        Some(beatmint_server::providers::Providers::at(&services));
    let prompt = "synthwave แบบวงดังวงหนึ่ง เร็ว";
    let (_, stream) = make_song(&h, prompt).await;
    let done = stream.last().unwrap();
    assert_eq!(done.0, "done", "{:?}", done.1);
    // The plan that is kept holds the brief that really made the song.
    let brief = done.1["plan"]["musicPrompt"].as_str().unwrap();
    assert!(
        brief.starts_with("Instrumental synthwave") && !brief.contains("วงดัง"),
        "{brief}"
    );
    let (_, mp3) = h.get(done.1["audioUrl"].as_str().unwrap()).await;
    assert_eq!(&mp3[3..3 + brief.len()], brief.as_bytes());
    let (_, again) = make_song(&h, prompt).await;
    assert_eq!(again[0].1["plan"]["musicPrompt"], brief);
}

#[tokio::test]
async fn a_refused_brief_from_claude_is_not_rewritten_and_other_failures_are_not_retried() {
    // Claude's own brief refused: nothing to cut, so the level fails as before.
    let mut h = Harness::build(false, false);
    let services = fake_services_with(200, 400).await;
    Arc::get_mut(&mut h.state).unwrap().providers =
        Some(beatmint_server::providers::Providers::at(&services));
    let (_, stream) = make_song(&h, "synthwave night drive").await;
    assert_eq!(stream.last().unwrap().0, "failed");
    // A music service that is down is not a refusal: one try, then failed.
    let mut h = Harness::build(false, false);
    let services = fake_services_with(400, 500).await;
    Arc::get_mut(&mut h.state).unwrap().providers =
        Some(beatmint_server::providers::Providers::at(&services));
    let (_, stream) = make_song(&h, "synthwave night drive").await;
    assert_eq!(stream.last().unwrap().0, "failed");
}

#[tokio::test]
async fn with_claude_the_plan_is_not_marked_as_a_fallback() {
    let mut h = Harness::build(false, false);
    let services = fake_services(200).await;
    Arc::get_mut(&mut h.state).unwrap().providers =
        Some(beatmint_server::providers::Providers::at(&services));
    let (_, stream) = make_song(&h, "synthwave night drive").await;
    assert_eq!(stream[1].1["fallback"], false);
    assert_eq!(stream[2].1["plan"]["fallback"], false);
}

#[tokio::test]
async fn without_claude_the_announcer_reads_a_built_in_line_aloud() {
    let mut h = Harness::build(false, false);
    let services = fake_services_with(400, 200).await;
    Arc::get_mut(&mut h.state).unwrap().providers =
        Some(beatmint_server::providers::Providers::at(&services));
    let summary = judge_log(&beatmap(), &[]).unwrap();
    let body = json!({ "title": "Test Level", "summary": summary });
    let (status, reply) = h.json("POST", "/api/commentary", body.clone()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(reply["fallback"], true);
    assert_eq!(reply["mock"], false);
    let url = reply["audioUrl"].as_str().unwrap().to_string();
    let variant: u32 = url["/api/commentary/rough-".len()..][..1].parse().unwrap();
    let line = beatmint_server::ai::canned_line(beatmint_server::providers::Moment::Rough, variant);
    assert_eq!(reply["text"], line);
    let (status, audio) = h.get(&url).await;
    assert_eq!(status, StatusCode::OK, "{url}");
    assert_eq!(&audio[..8], b"ID3voice");
    // The line is kept: asking again never waits for Claude.
    for _ in 0..6 {
        let (_, again) = h.json("POST", "/api/commentary", body.clone()).await;
        assert_eq!(again["fallback"], true);
        assert!(again["audioUrl"].is_string());
    }
}

#[tokio::test]
async fn a_failing_music_service_ends_the_stream_with_failed_and_caches_nothing() {
    let mut h = Harness::build(false, false);
    let providers = beatmint_server::providers::Providers::at(&fake_services(500).await);
    Arc::get_mut(&mut h.state).unwrap().providers = Some(providers);
    let (status, stream) = make_song(&h, "synthwave night drive").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(stream.last().unwrap().0, "failed");
    let (_, again) = make_song(&h, "synthwave night drive").await;
    assert_eq!(again.last().unwrap().0, "failed", "a failure is not cached");
}

/// A request to a host route from `ip` (as a tunnel reports it), with or without a passcode.
async fn host_request(
    h: &Harness,
    path: &str,
    ip: &str,
    passcode: Option<&str>,
    body: Value,
) -> (StatusCode, Value) {
    let mut request = Request::builder()
        .method("POST")
        .uri(path)
        .header("content-type", "application/json")
        .header("cf-connecting-ip", ip);
    if let Some(passcode) = passcode {
        request = request.header("x-host-passcode", passcode);
    }
    let (status, bytes) = h
        .send(request.body(Body::from(body.to_string())).unwrap())
        .await;
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

#[tokio::test]
async fn host_routes_need_the_passcode_and_players_do_not() {
    let h = Harness::new(true);
    h.upload_level().await;
    let (_, config) = h.json("GET", "/api/config", json!({})).await;
    assert_eq!(config["host"], true);
    assert!(!config.to_string().contains(HOST_PASSCODE));

    let song = json!({ "prompt": "synthwave" });
    let mint = json!({ "hash": h.hash });
    for (path, body) in [
        ("/api/host/session", json!({})),
        ("/api/host/songs", song.clone()),
        ("/api/host/mint", mint.clone()),
    ] {
        for (ip, wrong) in [
            ("198.51.100.1", None),
            ("198.51.100.2", Some("let-the-host-inn")),
        ] {
            let (status, reply) = host_request(&h, path, ip, wrong, body.clone()).await;
            assert_eq!(
                (status, reply["error"].as_str()),
                (StatusCode::UNAUTHORIZED, Some("wrong_passcode")),
                "{path} {wrong:?}"
            );
            assert!(!reply.to_string().contains(HOST_PASSCODE));
        }
    }
    let ok = Some(HOST_PASSCODE);
    let (status, _) = host_request(&h, "/api/host/session", "198.51.100.3", ok, json!({})).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = host_request(&h, "/api/host/songs", "198.51.100.3", ok, song).await;
    assert_eq!(status, StatusCode::OK);
    // This server has no key to mint with: the passcode is accepted, the mint is not on.
    let (status, reply) = host_request(&h, "/api/host/mint", "198.51.100.3", ok, mint).await;
    assert_eq!(
        (status, reply["error"].as_str()),
        (StatusCode::SERVICE_UNAVAILABLE, Some("host_mint_off"))
    );

    // What a player who scanned the QR code uses carries no passcode.
    assert_eq!(
        h.get("/api/raid/1").await.0,
        StatusCode::NOT_FOUND,
        "boss mode is off here"
    );
    assert_eq!(
        h.get(&format!("/api/levels/{}/beatmap.json", h.hash))
            .await
            .0,
        StatusCode::OK
    );
    let (status, _) = h.score(1, ALICE, human_log(&beatmap()), json!({})).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = make_song(&h, "anyone may still make a song from the home screen").await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn six_wrong_passcodes_in_a_row_shut_that_address_out_and_nobody_else() {
    let h = Harness::new(true);
    let guesser = "198.51.100.9";
    for guess in 0..5 {
        let (status, _) =
            host_request(&h, "/api/host/session", guesser, Some("guess"), json!({})).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "guess {guess}");
    }
    let (status, reply) =
        host_request(&h, "/api/host/session", guesser, Some("guess"), json!({})).await;
    assert_eq!(
        (status, reply["error"].as_str()),
        (StatusCode::TOO_MANY_REQUESTS, Some("passcode_blocked"))
    );
    // Shut out on every host route, even with the right passcode.
    for path in ["/api/host/session", "/api/host/mint", "/api/host/songs"] {
        let (status, _) = host_request(
            &h,
            path,
            guesser,
            Some(HOST_PASSCODE),
            json!({ "hash": h.hash }),
        )
        .await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{path}");
    }
    let (status, _) = host_request(
        &h,
        "/api/host/session",
        "198.51.100.10",
        Some(HOST_PASSCODE),
        json!({}),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn without_a_passcode_on_the_server_the_host_screen_is_closed() {
    let mut h = Harness::new(true);
    Arc::get_mut(&mut h.state).unwrap().host = beatmint_server::host::HostGate::new(None);
    let (_, config) = h.json("GET", "/api/config", json!({})).await;
    assert_eq!(config["host"], false);
    for path in ["/api/host/session", "/api/host/songs", "/api/host/mint"] {
        for passcode in [None, Some(""), Some(HOST_PASSCODE)] {
            let body = json!({ "hash": h.hash, "prompt": "x" });
            let (status, reply) = host_request(&h, path, "198.51.100.4", passcode, body).await;
            assert_eq!(
                (status, reply["error"].as_str()),
                (StatusCode::SERVICE_UNAVAILABLE, Some("host_off")),
                "{path} {passcode:?}"
            );
        }
    }
}

#[test]
fn a_forwarding_header_is_believed_only_from_this_machine() {
    use beatmint_server::client_ip;
    let mut headers = axum::http::HeaderMap::new();
    headers.insert("cf-connecting-ip", "198.51.100.7".parse().unwrap());
    let visitor: std::net::IpAddr = "198.51.100.7".parse().unwrap();
    let tunnel: std::net::SocketAddr = "127.0.0.1:5000".parse().unwrap();
    let stranger: std::net::SocketAddr = "203.0.113.50:5000".parse().unwrap();
    assert_eq!(client_ip(&headers, Some(tunnel)), visitor);
    assert_eq!(client_ip(&headers, None), visitor);
    // Sent straight to the server, the header could be anything: the connection's address counts.
    assert_eq!(client_ip(&headers, Some(stranger)), stranger.ip());
    assert_eq!(
        client_ip(&axum::http::HeaderMap::new(), Some(tunnel)),
        tunnel.ip()
    );
}

#[tokio::test]
async fn with_keys_the_announcer_writes_a_line_and_the_voice_follows() {
    let mut h = Harness::build(false, false);
    let providers = beatmint_server::providers::Providers::at(&fake_services(200).await);
    Arc::get_mut(&mut h.state).unwrap().providers = Some(providers);
    let summary = judge_log(&beatmap(), &[]).unwrap();
    let body = json!({ "title": "Test Level", "summary": summary });
    let (status, reply) = h.json("POST", "/api/commentary", body.clone()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(reply["text"], "นิ้วไวมาก อีกนิดเดียวขึ้นแท่น");
    assert_eq!(reply["mock"], false);
    let url = reply["audioUrl"].as_str().unwrap().to_string();
    assert!(url.starts_with("/api/commentary/rough-"), "{url}");
    // The reply did not wait for the voice; asking for it now waits until it is made.
    let (status, audio) = h.get(&url).await;
    assert_eq!(
        status,
        StatusCode::OK,
        "{url} {}",
        String::from_utf8_lossy(&audio)
    );
    assert_eq!(&audio[..8], b"ID3voice");

    let (_, leader) = h
        .json("POST", "/api/commentary", json!({ "event": "newLeader" }))
        .await;
    let leader_url = leader["audioUrl"].as_str().unwrap();
    assert!(
        leader_url.starts_with("/api/commentary/leader-"),
        "{leader_url}"
    );

    let (status, _) = h
        .json("POST", "/api/commentary", json!({ "title": "x" }))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    for (name, expected) in [
        ("great-0", StatusCode::NOT_FOUND),
        ("great-9", StatusCode::BAD_REQUEST),
        ("..%2Fx-0", StatusCode::BAD_REQUEST),
    ] {
        let (status, _) = h.get(&format!("/api/commentary/{name}/audio")).await;
        assert_eq!(status, expected, "{name}");
    }
}

#[tokio::test]
async fn the_mock_announcer_has_built_in_lines_and_no_voice() {
    let h = Harness::new(false);
    let (status, reply) = h
        .json("POST", "/api/commentary", json!({ "event": "newLeader" }))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(!reply["text"].as_str().unwrap().is_empty());
    assert_eq!(reply["audioUrl"], Value::Null);
    assert_eq!(reply["mock"], true);
}

#[tokio::test]
async fn without_mock_ai_generation_is_off_and_says_so() {
    let h = Harness::build(false, false);
    let (status, _) = make_song(&h, "night drive").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    let body = json!({ "title": "x", "summary": judge_log(&beatmap(), &[]).unwrap() });
    let (status, reply) = h.json("POST", "/api/commentary", body).await;
    assert_eq!(
        (status, reply["error"].as_str()),
        (StatusCode::SERVICE_UNAVAILABLE, Some("ai_not_configured"))
    );
    let (_, bytes) = h.get("/api/config").await;
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap()["ai"],
        Value::Null
    );
    let (_, bytes) = Harness::new(false).get("/api/config").await;
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap()["ai"],
        "mock"
    );
}

#[tokio::test]
async fn without_a_relayer_key_guest_play_is_off_and_says_so() {
    let h = Harness::new(true);
    let guest = json!({ "player": ALICE, "levelId": 1, "round": 0, "deadline": 1, "playId": 1, "score": 1, "signature": "0x00" });
    for path in ["setup", "play", "score", "claim"] {
        let (status, reply) = h
            .json("POST", &format!("/api/guest/{path}"), guest.clone())
            .await;
        assert_eq!(
            (status, reply["error"].as_str()),
            (
                StatusCode::SERVICE_UNAVAILABLE,
                Some("relayer_not_configured")
            ),
            "{path}"
        );
    }
    let (status, _) = h.get("/api/relayer").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    let (_, bytes) = h.get("/api/config").await;
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap()["chain"]["relayer"],
        Value::Null
    );
}

#[tokio::test]
async fn unknown_api_paths_are_json_404s() {
    let h = Harness::new(true);
    let (status, body) = h.json("GET", "/api/nope/deeper", json!(null)).await;
    assert_eq!(
        (status, body["error"].as_str()),
        (StatusCode::NOT_FOUND, Some("not_found"))
    );
}

/// The Cache-Control header of a GET, if there is one.
async fn cache_control(h: &Harness, path: &str) -> Option<String> {
    let request = Request::builder().uri(path).body(Body::empty()).unwrap();
    let response = app(h.state.clone()).oneshot(request).await.unwrap();
    response
        .headers()
        .get("cache-control")
        .map(|value| value.to_str().unwrap().to_string())
}

#[tokio::test]
async fn with_a_web_dir_the_server_serves_the_site_and_keeps_the_api() {
    let mut h = Harness::new(true);
    let site = std::path::PathBuf::from(env!("CARGO_TARGET_TMPDIR"))
        .join(format!("site-{}", std::process::id()));
    std::fs::create_dir_all(site.join("assets")).unwrap();
    std::fs::write(
        site.join("index.html"),
        "<!doctype html><title>BeatMint</title>",
    )
    .unwrap();
    std::fs::write(site.join("assets/app.js"), "console.log(1)").unwrap();
    std::fs::write(site.join("sw.js"), "// worker").unwrap();
    let mut config = h.state.config.clone();
    config.web_dir = Some(site);
    h.state = Arc::new(AppState {
        config,
        store: Store::new(h.state.config.data_dir.clone()),
        chain: None,
        signer: None,
        relayer: None,
        providers: None,
        announcer: Default::default(),
        raids: Default::default(),
        host: beatmint_server::host::HostGate::new(Some(HOST_PASSCODE.into())),
        minter: None,
        minted: Default::default(),
        scoring: tokio::sync::Mutex::new(()),
        song_limits: SongLimits::new(180, 20),
        level_limits: LevelLimits::new(20, u64::MAX),
        solana: None,
    });

    for (path, expected) in [
        ("/", "<!doctype html>"),
        ("/assets/app.js", "console.log(1)"),
        ("/sw.js", "// worker"),
        // The app routes in the browser, so an address it does not know is still the app.
        ("/some/page", "<!doctype html>"),
    ] {
        let (status, body) = h.get(path).await;
        assert_eq!(status, StatusCode::OK, "{path}");
        assert!(
            String::from_utf8_lossy(&body).starts_with(expected),
            "{path}"
        );
    }
    // Hashed files may be kept for good by browsers and a CDN; the page and the service
    // worker are always asked for again; the API is left alone.
    for (path, expected) in [
        (
            "/assets/app.js",
            Some("public, max-age=31536000, immutable"),
        ),
        ("/", Some("no-cache")),
        ("/sw.js", Some("no-store")),
        ("/some/page", Some("no-cache")),
        ("/api/health", None),
    ] {
        assert_eq!(cache_control(&h, path).await.as_deref(), expected, "{path}");
    }

    // Files outside the site are not reachable.
    let (_, body) = h.get("/../Cargo.toml").await;
    assert!(!String::from_utf8_lossy(&body).contains("[package]"));
    let (_, body) = h.get("/assets/%2e%2e/%2e%2e/Cargo.toml").await;
    assert!(!String::from_utf8_lossy(&body).contains("[package]"));

    // The API is still the API: JSON answers, never the app's page.
    assert_eq!(h.get("/api/health").await.0, StatusCode::OK);
    let (status, body) = h.json("GET", "/api/nope", json!(null)).await;
    assert_eq!(
        (status, body["error"].as_str()),
        (StatusCode::NOT_FOUND, Some("not_found"))
    );
}

#[tokio::test]
async fn the_rpc_proxy_only_passes_on_what_a_browser_needs() {
    use beatmint_server::rpc_method_allowed;
    for method in [
        "eth_call",
        "eth_chainId",
        "eth_getTransactionReceipt",
        "eth_sendRawTransaction",
        "eth_estimateGas",
        "net_version",
    ] {
        assert!(rpc_method_allowed(method, false), "{method}");
    }
    // Controlling the node is never passed on, however the request arrived.
    for method in [
        "anvil_setBalance",
        "evm_mine",
        "hardhat_impersonateAccount",
        "debug_traceCall",
        "admin_peers",
        "personal_unlockAccount",
        "",
    ] {
        assert!(!rpc_method_allowed(method, false), "{method}");
        assert!(!rpc_method_allowed(method, true), "{method}");
    }
    // The node's own (test) accounts are for someone at this machine, not for the internet.
    for method in [
        "eth_sendTransaction",
        "eth_sign",
        "eth_signTypedData_v4",
        "eth_accounts",
        "personal_sign",
    ] {
        assert!(!rpc_method_allowed(method, false), "{method}");
        assert!(rpc_method_allowed(method, true), "{method}");
    }

    // Refused before anything is sent to the chain (the harness has no chain to reach).
    let h = Harness::new(true);
    let denied = (StatusCode::FORBIDDEN, Some("rpc_method_not_allowed"));
    let (status, body) = h
        .json(
            "POST",
            "/rpc",
            json!({ "jsonrpc": "2.0", "id": 1, "method": "anvil_setBalance", "params": [] }),
        )
        .await;
    assert_eq!((status, body["error"].as_str()), denied);
    // One bad call hidden in a batch refuses the batch.
    let batch = json!([{ "jsonrpc": "2.0", "id": 1, "method": "eth_chainId" }, { "jsonrpc": "2.0", "id": 2, "method": "evm_mine" }]);
    let (status, body) = h.json("POST", "/rpc", batch).await;
    assert_eq!((status, body["error"].as_str()), denied);
    assert_eq!(
        h.json("POST", "/rpc", json!([])).await.0,
        StatusCode::BAD_REQUEST
    );

    // A request that came through a tunnel cannot spend from the node's accounts.
    for forwarded in ["cf-connecting-ip", "x-forwarded-for"] {
        let call =
            json!({ "jsonrpc": "2.0", "id": 1, "method": "eth_sendTransaction", "params": [] });
        let request = Request::builder()
            .method("POST")
            .uri("/rpc")
            .header("content-type", "application/json")
            .header(forwarded, "203.0.113.9")
            .body(Body::from(call.to_string()))
            .unwrap();
        let (status, body) = h.send(request).await;
        let body: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!((status, body["error"].as_str()), denied, "{forwarded}");
    }

    // Without contracts configured there is nothing to proxy to.
    let off = Harness::new(false);
    let (status, _) = off
        .json(
            "POST",
            "/rpc",
            json!({ "jsonrpc": "2.0", "id": 1, "method": "eth_chainId" }),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

/// The harness with a different chain id and public address.
fn harness_on(chain_id: u64, public_base_url: &str, allow: bool) -> Harness {
    let mut h = Harness::new(true);
    let mut config = h.state.config.clone();
    config.chain.as_mut().unwrap().chain_id = chain_id;
    config.public_base_url = public_base_url.into();
    config.allow_temporary_token_uri = allow;
    h.state = Arc::new(AppState {
        store: Store::new(config.data_dir.clone()),
        config,
        chain: None,
        signer: None,
        relayer: None,
        providers: None,
        announcer: Default::default(),
        raids: Default::default(),
        host: beatmint_server::host::HostGate::new(Some(HOST_PASSCODE.into())),
        minter: None,
        minted: Default::default(),
        scoring: tokio::sync::Mutex::new(()),
        song_limits: SongLimits::new(180, 20),
        level_limits: LevelLimits::new(20, u64::MAX),
        solana: None,
    });
    h
}

#[tokio::test]
async fn levels_are_not_minted_with_an_address_that_will_disappear() {
    async fn upload(h: &Harness) -> (StatusCode, Value) {
        let path = format!("/api/levels/{}/beatmap", h.hash);
        h.json(
            "PUT",
            &path,
            json!({ "title": "Test Level", "beatmap": beatmap() }),
        )
        .await
    }
    async fn blocked(h: &Harness) -> Value {
        h.json("GET", "/api/config", json!(null)).await.1["mintBlocked"].clone()
    }

    // On KUB testnet, a quick tunnel or localhost would be written into the NFT for good.
    for url in [
        "https://some-words-here.trycloudflare.com",
        "http://localhost:8787",
        "http://192.168.1.20:4173",
    ] {
        let h = harness_on(25925, url, false);
        let (status, body) = upload(&h).await;
        assert_eq!(
            (status, body["error"].as_str()),
            (StatusCode::CONFLICT, Some("temporary_public_url")),
            "{url}"
        );
        assert!(body["message"].as_str().unwrap().contains(url));
        assert_eq!(blocked(&h).await, "temporary_public_url");
        // Nothing was stored for the refused level.
        assert_eq!(
            h.get(&format!("/api/levels/{}/beatmap.json", h.hash))
                .await
                .0,
            StatusCode::NOT_FOUND
        );
    }

    // A permanent address is fine, and so is saying it is only a test.
    for (url, allow) in [
        ("https://beatmint.example.com", false),
        ("https://some-words-here.trycloudflare.com", true),
    ] {
        let h = harness_on(25925, url, allow);
        let (status, body) = upload(&h).await;
        assert_eq!(status, StatusCode::OK, "{url} {body}");
        assert!(body["tokenUri"].as_str().unwrap().starts_with(url));
        assert!(blocked(&h).await.is_null());
    }

    // The local rehearsal chain is thrown away anyway.
    let h = harness_on(31337, "http://localhost:5173", false);
    assert_eq!(upload(&h).await.0, StatusCode::OK);
    assert!(blocked(&h).await.is_null());
}

fn has_ffmpeg() -> bool {
    std::process::Command::new("ffmpeg")
        .arg("-version")
        .output()
        .is_ok()
}

#[tokio::test]
async fn a_level_song_gets_a_smaller_opus_copy_and_keeps_the_original() {
    if !has_ffmpeg() {
        eprintln!("skipped: ffmpeg is not installed");
        return;
    }
    let h = Harness::new(true);
    let wav = beatmint_server::ai::mock_song(&beatmint_server::ai::mock_plan("opus test"));
    let hash = h.upload_level_for(&wav).await;
    let put = |bytes: Vec<u8>| {
        Request::builder()
            .method("PUT")
            .uri(format!("/api/levels/{hash}/audio"))
            .header("content-type", "audio/wav")
            .body(Body::from(bytes))
            .unwrap()
    };
    assert_eq!(h.send(put(wav.clone())).await.0, StatusCode::NO_CONTENT);

    let path = format!("/api/levels/{hash}/audio");
    let (status, original) = h.get(&path).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(original, wav, "the original is served untouched by default");

    let (status, opus) = h.get(&format!("{path}?format=opus")).await;
    assert_eq!(status, StatusCode::OK);
    // Both copies are named by the level's hash and never change: a CDN may keep them.
    let (_, by_name) = h.get(&format!("{path}.webm")).await;
    assert_eq!(
        by_name, opus,
        "the smaller copy under a name that ends like a file"
    );
    let (_, by_name) = h.get(&format!("{path}.bin")).await;
    assert_eq!(by_name, wav, "and the original");
    for address in [
        path.clone(),
        format!("{path}?format=opus"),
        format!("{path}.webm"),
        format!("{path}.bin"),
    ] {
        assert_eq!(
            cache_control(&h, &address).await.as_deref(),
            Some("public, max-age=31536000, immutable"),
            "{address}"
        );
    }
    assert_eq!(&opus[..4], &[0x1a, 0x45, 0xdf, 0xa3], "a WebM file");
    assert!(
        opus.len() * 3 < wav.len(),
        "{} bytes of Opus for {} bytes of WAV",
        opus.len(),
        wav.len()
    );
    // An unknown format is just the original.
    assert_eq!(h.get(&format!("{path}?format=flac")).await.1, wav);
}

#[tokio::test]
async fn without_an_opus_copy_the_original_is_served() {
    // Turned off, and separately: an upload ffmpeg will not touch (a playlist naming a file).
    let mut h = Harness::new(true);
    let mut config = h.state.config.clone();
    config.audio_opus_kbps = 0;
    h.state = Arc::new(AppState {
        store: Store::new(config.data_dir.clone()),
        config,
        chain: None,
        signer: None,
        relayer: None,
        providers: None,
        announcer: Default::default(),
        raids: Default::default(),
        host: beatmint_server::host::HostGate::new(Some(HOST_PASSCODE.into())),
        minter: None,
        minted: Default::default(),
        scoring: tokio::sync::Mutex::new(()),
        song_limits: SongLimits::new(180, 20),
        level_limits: LevelLimits::new(20, u64::MAX),
        solana: None,
    });
    let hash = h.upload_level_for(b"not really audio").await;
    let path = format!("/api/levels/{hash}/audio");
    let put = |bytes: &[u8]| {
        Request::builder()
            .method("PUT")
            .uri(&path)
            .header("content-type", "audio/mpeg")
            .body(Body::from(bytes.to_vec()))
            .unwrap()
    };
    assert_eq!(
        h.send(put(b"not really audio")).await.0,
        StatusCode::NO_CONTENT
    );
    let (status, body) = h.get(&format!("{path}?format=opus")).await;
    assert_eq!(
        (status, body.as_slice()),
        (StatusCode::OK, &b"not really audio"[..])
    );
    // The original standing in for the smaller copy is not kept for long under its address.
    for address in [format!("{path}?format=opus"), format!("{path}.webm")] {
        assert_eq!(
            cache_control(&h, &address).await.as_deref(),
            Some("public, max-age=60"),
            "{address}"
        );
    }

    let on = Harness::new(true);
    let playlist = b"ffconcat version 1.0\nfile /etc/hostname\n";
    let hash = on.upload_level_for(playlist).await;
    let path = format!("/api/levels/{hash}/audio");
    let request = Request::builder()
        .method("PUT")
        .uri(&path)
        .header("content-type", "audio/mpeg")
        .body(Body::from(playlist.to_vec()))
        .unwrap();
    assert_eq!(on.send(request).await.0, StatusCode::NO_CONTENT);
    let (_, body) = on.get(&format!("{path}?format=opus")).await;
    assert_eq!(body, playlist, "ffmpeg refused it, so no copy was made");
}

/// A level uploaded with the prompt its song was made from.
async fn upload_with_prompt(h: &Harness, prompt: Option<&str>) {
    let body = json!({ "title": "Night Drive", "prompt": prompt, "beatmap": beatmap() });
    let (status, _) = h
        .json("PUT", &format!("/api/levels/{}/beatmap", h.hash), body)
        .await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn in_boss_mode_the_boss_is_written_and_voiced_once_and_kept_with_the_level() {
    let mut h = Harness::with_flags(false, false, true);
    let paid = Arc::new(AtomicU32::new(0));
    let services = fake_services_counted(200, 200, paid.clone()).await;
    Arc::get_mut(&mut h.state).unwrap().providers =
        Some(beatmint_server::providers::Providers::at(&services));

    let (_, stream) = make_song(&h, "synthwave night drive").await;
    let boss = stream.last().unwrap().1["boss"].clone();
    assert_eq!(boss["name"], "ดีเจนีออนตาเดียว");
    assert_eq!(boss["lines"]["half"], "เฮ้ย น้ำมันเหลือครึ่งถังแล้ว");
    assert_eq!(boss["fallback"], false);
    assert_eq!(
        boss["voiced"],
        json!(["opening", "half", "victory", "defeat"])
    );
    // Boss Rush: its two later forms came in the same request.
    assert_eq!(boss["forms"][0]["name"], "ดีเจนีออนเทอร์โบ");
    assert_eq!(boss["forms"][1]["name"], "จักรพรรดินีออน");
    assert_eq!(boss["forms"][1]["fallback"], false);
    let id = stream.last().unwrap().1["plan"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let (status, voice) = h.get(&format!("/api/songs/{id}/boss-opening.mp3")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(&voice[..8], b"ID3voice");
    let (status, _) = h.get(&format!("/api/songs/{id}/boss-nothing.mp3")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // The level is stored as soon as the song is done, before the later forms have voices.
    upload_with_prompt(&h, Some("synthwave night drive")).await;
    let path = format!("/api/levels/{}/metadata.json", h.hash);
    let early = h.json("GET", &path, json!({})).await.1;
    for key in ["name", "personality", "lines", "fallback", "voiced"] {
        assert_eq!(early["boss"][key], boss[key], "{key}");
    }

    // The later forms are voiced behind everything else: eight lines, then nothing more.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    while paid.load(Ordering::Relaxed) < 13 && std::time::Instant::now() < deadline {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    // Until the boss is written again with them.
    let mut late = h.json("GET", &path, json!({})).await.1;
    while late["boss"]["forms"][1]["voiced"].as_array().map(Vec::len) != Some(4)
        && std::time::Instant::now() < deadline
    {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        late = h.json("GET", &path, json!({})).await.1;
    }
    assert_eq!(
        paid.load(Ordering::Relaxed),
        13,
        "one request for the boss, four voices for its first form, eight for its later forms"
    );
    for form in 0..2 {
        assert_eq!(
            late["boss"]["forms"][form]["voiced"]
                .as_array()
                .unwrap()
                .len(),
            4,
            "the level finds the later voices with its song"
        );
    }
    let (status, voice) = h.get(&format!("/api/songs/{id}/boss2-opening.mp3")).await;
    assert_eq!((status, &voice[..8]), (StatusCode::OK, &b"ID3voice"[..]));

    // Asking again costs nothing: the same boss comes back, with all its voices.
    let (_, again) = make_song(&h, "Synthwave night drive").await;
    assert_eq!(again[0].1["cached"], true);
    assert_eq!(again[0].1["boss"]["name"], boss["name"]);
    assert_eq!(again[0].1["boss"]["forms"], late["boss"]["forms"]);

    // The level made from that prompt keeps the boss and its own copy of the voices, and
    // the voices of the later forms that arrived after it was stored come from the song.
    for file in ["boss-defeat.mp3", "boss2-half.mp3", "boss3-defeat.mp3"] {
        let request = Request::builder()
            .uri(format!("/api/levels/{}/{file}", h.hash))
            .body(Body::empty())
            .unwrap();
        let response = app(h.state.clone()).oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK, "{file}");
        assert_eq!(response.headers()["content-type"], "audio/mpeg");
        assert!(
            response.headers()["cache-control"]
                .to_str()
                .unwrap()
                .contains("immutable")
        );
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(&bytes[..8], b"ID3voice");
    }
    let (status, _) = h
        .get(&format!("/api/levels/{}/boss4-opening.mp3", h.hash))
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(
        paid.load(Ordering::Relaxed),
        13,
        "minting pays for nothing more"
    );
}

#[tokio::test]
async fn without_claude_the_boss_is_the_built_in_one_for_the_music_and_still_gets_a_voice() {
    let mut h = Harness::with_flags(false, false, true);
    let services = fake_services_with(400, 200).await;
    Arc::get_mut(&mut h.state).unwrap().providers =
        Some(beatmint_server::providers::Providers::at(&services));
    let (_, stream) = make_song(&h, "synthwave night drive").await;
    let boss = &stream.last().unwrap().1["boss"];
    let built_in = beatmint_server::boss::fallback("synthwave night drive", "");
    assert_eq!(boss["fallback"], true);
    assert_eq!(boss["personality"], built_in.personality.as_str());
    assert_eq!(boss["lines"]["opening"], built_in.lines.opening.as_str());
    assert_eq!(boss["voiced"].as_array().unwrap().len(), 4);
    // With no language model the later forms are the built-in ones too.
    // (The template's name is chosen by the title too, so it is read from the reply.)
    let first = boss["name"].as_str().unwrap();
    assert_eq!(boss["forms"][0]["name"], format!("{first} ร่างคลั่ง"));
    assert_eq!(
        boss["forms"][0]["personality"],
        built_in.form(2).personality.as_str()
    );
    assert_eq!(
        boss["forms"][1]["lines"]["defeat"],
        built_in.form(3).lines.defeat.as_str()
    );
    assert_eq!(boss["forms"][1]["fallback"], true);
}

#[tokio::test]
async fn with_mock_ai_the_boss_is_built_in_and_silent_and_any_level_gets_one() {
    let h = Harness::with_flags(false, true, true);
    let (_, stream) = make_song(&h, "heavy metal guitar").await;
    let boss = &stream.last().unwrap().1["boss"];
    assert_eq!(boss["fallback"], true);
    assert_eq!(boss["voiced"], json!([]));
    assert_eq!(
        boss["personality"],
        beatmint_server::boss::fallback("heavy metal guitar", "")
            .personality
            .as_str()
    );

    // A level from an uploaded file has no prompt and no song: it still has a boss.
    upload_with_prompt(&h, None).await;
    let (_, metadata) = h
        .json(
            "GET",
            &format!("/api/levels/{}/metadata.json", h.hash),
            json!({}),
        )
        .await;
    assert_eq!(metadata["boss"]["fallback"], true);
    assert!(
        metadata["boss"]["lines"]["victory"]
            .as_str()
            .is_some_and(|line| !line.is_empty())
    );
    assert_eq!(metadata["boss"]["forms"].as_array().unwrap().len(), 2);
    assert_eq!(boss["forms"][1]["voiced"], json!([]));
    let (status, _) = h
        .get(&format!("/api/levels/{}/boss-opening.mp3", h.hash))
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn with_boss_mode_off_no_boss_is_made_or_stored() {
    let mut h = Harness::build(false, false);
    let paid = Arc::new(AtomicU32::new(0));
    let services = fake_services_counted(200, 200, paid.clone()).await;
    Arc::get_mut(&mut h.state).unwrap().providers =
        Some(beatmint_server::providers::Providers::at(&services));
    let (_, stream) = make_song(&h, "synthwave night drive").await;
    assert_eq!(stream.last().unwrap().1["boss"], Value::Null);
    assert_eq!(paid.load(Ordering::Relaxed), 0);
    upload_with_prompt(&h, Some("synthwave night drive")).await;
    let (_, metadata) = h
        .json(
            "GET",
            &format!("/api/levels/{}/metadata.json", h.hash),
            json!({}),
        )
        .await;
    assert_eq!(metadata["boss"], Value::Null);
}

/// What the engine says a log does to a boss.
fn damage_of(log: &[Value]) -> u64 {
    let events: Vec<beatmint_engine::InputEvent> =
        serde_json::from_value(Value::Array(log.to_vec())).unwrap();
    let replay = beatmint_engine::replay_log(&beatmap(), &events).unwrap();
    u64::from(beatmint_engine::boss::damage(&replay.summary))
}

#[tokio::test]
async fn without_boss_mode_there_is_no_raid() {
    let h = Harness::new(true);
    h.upload_level().await;
    let (status, body) = h.json("GET", "/api/raid/1", json!({})).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["error"], "boss_mode_off");
    let (status, _) = h
        .json("POST", "/api/raid/join", json!({ "playId": 1 }))
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    // A score is still signed exactly as before.
    let (status, _) = h.score(1, ALICE, human_log(&beatmap()), json!({})).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn raid_damage_is_what_the_server_replayed_once_per_paid_play() {
    let h = Harness::with_flags(true, true, true);
    h.upload_level().await;
    let solo = u64::from(beatmint_engine::boss::solo_hp(&beatmap()));

    let (status, fresh) = h.json("GET", "/api/raid/1", json!({})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(fresh["round"], 1);
    // Round 1 on chain is the level's second round: the second tier of the rush, the angry
    // form, with half as many hit points again.
    assert_eq!(
        (fresh["tier"].as_u64(), fresh["tiers"].as_u64()),
        (Some(2), Some(3))
    );
    assert_eq!(fresh["form"], 2);
    assert_eq!(fresh["maxHp"], solo * 4 * 3 / 2);
    assert_eq!(fresh["hp"], solo * 4 * 3 / 2);
    assert!(
        fresh.get("rush").is_none(),
        "only the last tier sums up the rush"
    );
    assert_eq!(fresh["players"], 0);
    assert_eq!(fresh["hash"], h.hash.as_str());
    assert_eq!(fresh["title"], "Test Level");
    assert!(
        fresh["boss"]["lines"]["opening"]
            .as_str()
            .is_some_and(|line| !line.is_empty())
    );

    // Joining counts the player at once; their damage comes later.
    let (status, joined) = h
        .json("POST", "/api/raid/join", json!({ "playId": 1 }))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        (joined["players"].as_u64(), joined["damage"].as_u64()),
        (Some(1), Some(0))
    );

    let first = human_log(&beatmap());
    let (status, _) = h.score(1, ALICE, first.clone(), json!({})).await;
    assert_eq!(status, StatusCode::OK);
    // Asking again for the same play adds nothing.
    let (status, _) = h.score(1, ALICE, first.clone(), json!({})).await;
    assert_eq!(status, StatusCode::OK);
    let (_, after_one) = h.json("GET", "/api/raid/1", json!({})).await;
    assert_eq!(after_one["damage"], damage_of(&first));
    assert_eq!(after_one["plays"], 1);

    // A run the server refuses does no damage: AUTO PLAY, and a play of a closed round.
    let (status, _) = h.score(6, ALICE, auto_log(&beatmap()), json!({})).await;
    assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY);
    let (status, _) = h.score(3, ALICE, first.clone(), json!({})).await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (_, unchanged) = h.json("GET", "/api/raid/1", json!({})).await;
    assert_eq!(unchanged["damage"], after_one["damage"]);

    // A second paid play by the same player adds to the same fight.
    let second: Vec<Value> = first.iter().skip(10).cloned().collect();
    let (status, _) = h.score(6, ALICE, second.clone(), json!({})).await;
    assert_eq!(status, StatusCode::OK);
    let (_, after_two) = h.json("GET", "/api/raid/1", json!({})).await;
    assert_eq!(after_two["damage"], damage_of(&first) + damage_of(&second));
    assert_eq!(
        (after_two["players"].as_u64(), after_two["plays"].as_u64()),
        (Some(1), Some(2))
    );
    assert_eq!(after_two["top"][0]["player"], format!("{ALICE:#x}"));
    assert_eq!(after_two["top"][0]["plays"], 2);
    assert!(after_two["seq"].as_u64() > after_one["seq"].as_u64());

    let (status, _) = h.json("GET", "/api/raid/99", json!({})).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, body) = h
        .json("POST", "/api/raid/join", json!({ "playId": 404 }))
        .await;
    assert_eq!(
        (status, body["error"].as_str()),
        (StatusCode::NOT_FOUND, Some("unknown_play"))
    );
    let (status, body) = h
        .json("POST", "/api/raid/join", json!({ "playId": 3 }))
        .await;
    assert_eq!(
        (status, body["error"].as_str()),
        (StatusCode::CONFLICT, Some("round_over"))
    );
}

/// The fight of `round` of level 1 on the test chain, as the raid keeps it.
fn raid_key(round: u64) -> beatmint_server::raid::RaidKey {
    beatmint_server::raid::RaidKey {
        scope: format!("31337-{VAULT:#x}"),
        level_id: 1,
        round,
    }
}

#[tokio::test]
async fn boss_rush_the_same_run_scores_the_same_and_does_the_same_damage_at_every_tier() {
    let mut h = Harness::with_flags(true, true, true);
    let hash = B256::from(beatmap().hash());
    // One paid play in each of four rounds of level 1: tiers 1, 2, 3 and 1 again. (On a real
    // chain only the newest round is open; the score is not affected either way.)
    let plays: HashMap<u64, PlayInfo> = (0..4)
        .map(|round| {
            (
                20 + round,
                PlayInfo {
                    round,
                    ..play(ALICE, hash)
                },
            )
        })
        .collect();
    Arc::get_mut(&mut h.state).unwrap().chain = Some(Chain::Fixed(plays));
    h.upload_level().await;
    let solo = u64::from(beatmint_engine::boss::solo_hp(&beatmap()));
    let log = human_log(&beatmap());
    let mut scores = Vec::new();
    for round in 0..4 {
        let (status, body) = h.score(20 + round, ALICE, log.clone(), json!({})).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        scores.push((body["score"].clone(), body["summary"].clone()));
    }
    // The score and the judged run are the engine's, the same at every tier, and the input
    // log that was signed for is the very one that was sent.
    let events: Vec<beatmint_engine::InputEvent> =
        serde_json::from_value(Value::Array(log.clone())).unwrap();
    let expected = judge_log(&beatmap(), &events).unwrap();
    for (score, summary) in &scores {
        assert_eq!(score, &json!(expected.score));
        assert_eq!(summary, &scores[0].1);
    }
    // The same damage at every tier; only the shared hit points grow: ×1, ×1.5, ×2, ×1.
    let fights: Vec<(u64, usize, u64, u64)> = (0..4)
        .map(|round| {
            let s = h.state.raids.snapshot(&raid_key(round), solo);
            (s.tier, s.form, s.max_hp, s.damage)
        })
        .collect();
    let damage = damage_of(&log);
    let party = solo * 4;
    let capped = |max: u64| damage.min(max);
    assert_eq!(
        fights,
        [
            (1, 1, party, capped(party)),
            (2, 2, party * 3 / 2, capped(party * 3 / 2)),
            (3, 3, party * 2, capped(party * 2)),
            (1, 1, party, capped(party)),
        ]
    );
    // When the last form is fought, the host screen gets the damage of the whole rush.
    let last = h.state.raids.snapshot(&raid_key(2), solo);
    let rush = last.rush.unwrap();
    assert_eq!(
        (rush.len(), rush[0].damage, rush[0].plays),
        (1, damage * 3, 3)
    );
    // The raid on screen is the newest round's: the first form again, with its boss.
    let (_, view) = h.json("GET", "/api/raid/1", json!({})).await;
    assert_eq!(
        (
            view["round"].as_u64(),
            view["tier"].as_u64(),
            view["form"].as_u64()
        ),
        (Some(3), Some(1), Some(1))
    );
    assert_eq!(view["boss"]["forms"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn a_level_stored_before_boss_rush_gets_the_built_in_later_forms() {
    let h = Harness::with_flags(true, true, true);
    h.upload_level().await;
    // Its meta.json as it was written before there were forms: a boss of one form.
    let path = h
        .state
        .config
        .data_dir
        .join("levels")
        .join(&h.hash)
        .join("meta.json");
    let mut meta: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    let old = json!({ "name": "เจ้าบีตรุ่นเก่า", "personality": "ขี้แกล้ง", "lines": { "opening": "มาเลย ลองดูสิ", "half": "โอ๊ย เหลือครึ่งแล้ว", "victory": "ข้าชนะ ไว้มาใหม่", "defeat": "ยอมแล้ว เก่งมาก" }, "fallback": false, "voiced": [] });
    meta["boss"] = old.clone();
    std::fs::write(&path, serde_json::to_vec(&meta).unwrap()).unwrap();

    let (status, view) = h.json("GET", "/api/raid/1", json!({})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        view["form"], 2,
        "round 1 of the test chain fights the angry form"
    );
    assert_eq!(view["boss"]["name"], "เจ้าบีตรุ่นเก่า");
    assert_eq!(view["boss"]["forms"][0]["name"], "เจ้าบีตรุ่นเก่า ร่างคลั่ง");
    assert_eq!(view["boss"]["forms"][1]["name"], "เจ้าบีตรุ่นเก่า ร่างสุดท้าย");
    let (_, metadata) = h
        .json(
            "GET",
            &format!("/api/levels/{}/metadata.json", h.hash),
            json!({}),
        )
        .await;
    assert_eq!(metadata["boss"]["forms"], view["boss"]["forms"]);
    // Its stored file is left as it was.
    let stored: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    assert_eq!(stored["boss"], old);
    // A later form with no recording is simply not voiced.
    let (status, _) = h
        .get(&format!("/api/levels/{}/boss2-opening.mp3", h.hash))
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn closing_a_round_from_the_host_screen_needs_the_passcode_and_a_key_to_send_it_with() {
    let h = Harness::with_flags(true, true, true);
    let close = |passcode: Option<&str>| {
        let mut request = Request::builder()
            .method("POST")
            .uri("/api/host/close-round")
            .header("content-type", "application/json");
        if let Some(passcode) = passcode {
            request = request.header("x-host-passcode", passcode);
        }
        request
            .body(Body::from(json!({ "levelId": 1 }).to_string()))
            .unwrap()
    };
    let (status, _) = h.send(close(None)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = h.send(close(Some("not-it"))).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    // The right passcode, but this server has no key of its own to send the transaction.
    let (status, body) = h.send(close(Some(HOST_PASSCODE))).await;
    let body: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(
        (status, body["error"].as_str()),
        (StatusCode::SERVICE_UNAVAILABLE, Some("host_close_off"))
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fifty_players_at_once_add_up_exactly_and_the_stream_reports_it() {
    const PLAYERS: u64 = 50;
    let mut h = Harness::with_flags(true, true, true);
    let hash = B256::from(beatmap().hash());
    let signers: Vec<PrivateKeySigner> = (0..PLAYERS).map(|_| PrivateKeySigner::random()).collect();
    let plays: HashMap<u64, PlayInfo> = signers
        .iter()
        .enumerate()
        .map(|(i, signer)| (100 + i as u64, play(signer.address(), hash)))
        .collect();
    {
        let state = Arc::get_mut(&mut h.state).unwrap();
        state.chain = Some(Chain::Fixed(plays));
        // Enough hit points that nothing is cut off at zero: every point must be counted.
        state.raids = beatmint_server::raid::Raids::new(1000, 1, None);
    }
    h.upload_level().await;
    let h = Arc::new(h);

    // The host screen's stream, open before anyone plays.
    let request = Request::builder()
        .uri("/api/raid/1/events")
        .body(Body::empty())
        .unwrap();
    let response = app(h.state.clone()).oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["content-type"], "text/event-stream");
    let mut body = response.into_body();

    // Everyone plays a different run and sends it at the same moment.
    let logs: Vec<Vec<Value>> = (0..PLAYERS as usize)
        .map(|i| human_log(&beatmap()).into_iter().skip(i % 13).collect())
        .collect();
    let expected: u64 = logs.iter().map(|log| damage_of(log)).sum();
    let started = std::time::Instant::now();
    let sending: Vec<_> = signers
        .iter()
        .zip(&logs)
        .enumerate()
        .map(|(i, (signer, log))| {
            let (h, log, player) = (h.clone(), log.clone(), signer.address());
            let key = alloy_primitives::hex::encode_prefixed(signer.to_bytes());
            tokio::spawn(async move {
                let play_id = 100 + i as u64;
                let (status, _) = h
                    .json("POST", "/api/raid/join", json!({ "playId": play_id }))
                    .await;
                assert_eq!(status, StatusCode::OK);
                let (status, body) = h
                    .score_signed_by(&key, play_id, 1, player, log, json!({}))
                    .await;
                assert_eq!(status, StatusCode::OK, "{body}");
            })
        })
        .collect();
    for task in sending {
        task.await.unwrap();
    }
    let took = started.elapsed();

    let (_, raid) = h.json("GET", "/api/raid/1", json!({})).await;
    assert_eq!(
        raid["damage"], expected,
        "every replayed point is in the shared total"
    );
    assert_eq!(
        (raid["players"].as_u64(), raid["plays"].as_u64()),
        (Some(PLAYERS), Some(PLAYERS))
    );
    let best = logs.iter().map(|log| damage_of(log)).max().unwrap();
    assert_eq!(raid["top"][0]["damage"], best);
    assert_eq!(raid["top"].as_array().unwrap().len(), 5);
    assert!(
        took < std::time::Duration::from_secs(10),
        "50 runs took {took:?}"
    );

    // The stream saw the fight go from untouched to its final state, never backwards.
    let mut seen: Vec<Value> = Vec::new();
    let mut text = String::new();
    let reading = async {
        while let Some(frame) = body.frame().await {
            if let Some(data) = frame.unwrap().data_ref() {
                text.push_str(std::str::from_utf8(data).unwrap());
            }
            seen = events(text.as_bytes())
                .into_iter()
                .map(|(_, data)| data)
                .collect();
            if seen.last().is_some_and(|last| last["plays"] == PLAYERS) {
                break;
            }
        }
    };
    tokio::time::timeout(std::time::Duration::from_secs(10), reading)
        .await
        .expect("the stream reaches the final state");
    assert_eq!(seen[0]["damage"], 0);
    assert_eq!(seen.last().unwrap()["damage"], expected);
    assert!(seen.windows(2).all(
        |pair| pair[0]["damage"].as_u64() <= pair[1]["damage"].as_u64()
            && pair[0]["seq"].as_u64() < pair[1]["seq"].as_u64()
    ));
}

#[tokio::test]
async fn a_title_with_pieces_of_json_never_reaches_the_nft_metadata() {
    // What `just make-fallbacks` stored on 13 Dec 2026 as the title of the lo-fi level.
    let leaked = "ฝนตกชิลๆ อ่านหนังสือ','difficulty':'easy";
    let prompt = "lo-fi ฝนตก ชิลๆ อ่านหนังสือ";
    let h = Harness::build(false, false);
    let path = format!("/api/levels/{}/beatmap", h.hash);
    let body = json!({ "title": leaked, "prompt": prompt, "beatmap": beatmap() });
    let (status, _) = h.json("PUT", &path, body).await;
    assert_eq!(status, StatusCode::OK);
    let (_, meta) = h
        .json(
            "GET",
            &format!("/api/levels/{}/metadata.json", h.hash),
            json!(null),
        )
        .await;
    assert_eq!(meta["name"], prompt);

    // A level from the player's own file has no prompt, and keeps the name they gave it.
    let h = Harness::build(false, false);
    let body = json!({ "title": "Don't Stop: Live", "beatmap": beatmap() });
    let (status, _) = h.json("PUT", &path, body).await;
    assert_eq!(status, StatusCode::OK);
    let (_, meta) = h
        .json(
            "GET",
            &format!("/api/levels/{}/metadata.json", h.hash),
            json!(null),
        )
        .await;
    assert_eq!(meta["name"], "Don't Stop: Live");
}

/// A level stored by a build from before beatmaps named their song.
async fn store_old_level(h: &Harness) -> String {
    let mut old = beatmap();
    old.audio_hash = None;
    let hash = old.hash_hex();
    assert!(
        h.state
            .store
            .save_level(&hash, "Old Level", None, &old, None)
            .await
            .unwrap()
    );
    hash
}

fn audio_request(hash: &str, bytes: Vec<u8>, headers: &[(&str, &str)]) -> Request<Body> {
    let mut request = Request::builder()
        .method("PUT")
        .uri(format!("/api/levels/{hash}/audio"))
        .header("content-type", "audio/mpeg");
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    request.body(Body::from(bytes)).unwrap()
}

/// Sends the test level's notes made for `song`, as a browser at `headers` would.
async fn put_level_from(h: &Harness, song: &[u8], headers: &[(&str, &str)]) -> (StatusCode, Value) {
    let level = beatmap_for(song);
    let mut request = Request::builder()
        .method("PUT")
        .uri(format!("/api/levels/{}/beatmap", level.hash_hex()))
        .header("content-type", "application/json");
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    let body = json!({ "title": "Mine", "beatmap": level }).to_string();
    let (status, bytes) = h.send(request.body(Body::from(body)).unwrap()).await;
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

#[tokio::test]
async fn a_new_level_must_name_its_song_and_an_old_one_keeps_its_first_song() {
    let h = Harness::new(false);
    let mut unnamed = beatmap();
    unnamed.audio_hash = None;
    let hash = unnamed.hash_hex();
    let path = format!("/api/levels/{hash}/beatmap");
    let (status, body) = h
        .json("PUT", &path, json!({ "title": "x", "beatmap": unnamed }))
        .await;
    assert_eq!(
        (status, body["error"].as_str()),
        (StatusCode::BAD_REQUEST, Some("no_audio_hash"))
    );
    assert!(h.state.store.meta(&hash).await.unwrap().is_none());

    // A level stored before then is still answered as it was, and is not changed.
    assert_eq!(store_old_level(&h).await, hash);
    let (status, _) = h
        .json(
            "PUT",
            &path,
            json!({ "title": "Another title", "beatmap": unnamed }),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let meta = h.state.store.meta(&hash).await.unwrap().unwrap();
    assert_eq!(meta.title, "Old Level");
    // Its song is the first one sent: the same file again is fine, another is refused.
    assert_eq!(
        h.send(audio_request(&hash, b"first".to_vec(), &[])).await.0,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        h.send(audio_request(&hash, b"first".to_vec(), &[])).await.0,
        StatusCode::NO_CONTENT
    );
    let (status, body) = h.send(audio_request(&hash, b"second".to_vec(), &[])).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["error"],
        "audio_taken"
    );
    let (_, stored) = h.get(&format!("/api/levels/{hash}/audio")).await;
    assert_eq!(stored, b"first");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn songs_sent_at_the_same_moment_cannot_both_be_the_first() {
    let h = Harness::new(false);
    let hash = store_old_level(&h).await;
    let tasks: Vec<_> = (0..8u8)
        .map(|i| {
            let request = audio_request(&hash, vec![i; 256 * 1024], &[]);
            tokio::spawn(app(h.state.clone()).oneshot(request))
        })
        .collect();
    let mut first = Vec::new();
    for (i, task) in tasks.into_iter().enumerate() {
        match task.await.unwrap().unwrap().status() {
            StatusCode::NO_CONTENT => first.push(i as u8),
            StatusCode::CONFLICT => {}
            other => panic!("upload {i}: {other}"),
        }
    }
    assert_eq!(first.len(), 1, "stored by uploads {first:?}");
    let (_, stored) = h.get(&format!("/api/levels/{hash}/audio")).await;
    assert_eq!(stored, vec![first[0]; 256 * 1024]);
}

#[tokio::test]
async fn one_address_adds_only_so_many_new_levels_an_hour_and_the_host_is_not_counted() {
    let mut h = Harness::new(false);
    Arc::get_mut(&mut h.state).unwrap().level_limits = LevelLimits::new(2, u64::MAX);
    let alice = [("cf-connecting-ip", "203.0.113.7")];
    let bob = [("cf-connecting-ip", "203.0.113.8")];
    assert_eq!(put_level_from(&h, b"one", &alice).await.0, StatusCode::OK);
    assert_eq!(put_level_from(&h, b"two", &alice).await.0, StatusCode::OK);
    // A stored level sent again adds nothing and is not counted.
    assert_eq!(put_level_from(&h, b"one", &alice).await.0, StatusCode::OK);
    let (status, body) = put_level_from(&h, b"three", &alice).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(body["error"], "level_limit");
    assert!(body["retryAfterSeconds"].as_u64().unwrap() > 3500, "{body}");
    let three = beatmap_for(b"three").hash_hex();
    assert!(h.state.store.meta(&three).await.unwrap().is_none());

    assert_eq!(
        put_level_from(&h, b"three", &bob).await.0,
        StatusCode::OK,
        "another address is not held up"
    );
    let host = [
        ("cf-connecting-ip", "203.0.113.7"),
        ("x-host-passcode", HOST_PASSCODE),
    ];
    assert_eq!(
        put_level_from(&h, b"four", &host).await.0,
        StatusCode::OK,
        "the host is not counted"
    );
    let guess = [
        ("cf-connecting-ip", "203.0.113.9"),
        ("x-host-passcode", "guess"),
    ];
    assert_eq!(
        put_level_from(&h, b"five", &guess).await.0,
        StatusCode::UNAUTHORIZED,
        "a wrong passcode is refused, not taken for a player"
    );
}

#[tokio::test]
async fn once_the_levels_fill_their_room_only_the_host_adds_more() {
    let mut h = Harness::new(false);
    let song_a = vec![1u8; 3000];
    let a = h.upload_level_for(&song_a).await;
    assert_eq!(
        h.send(audio_request(&a, song_a.clone(), &[])).await.0,
        StatusCode::NO_CONTENT
    );
    let used = h.state.store.levels_bytes().await.unwrap();
    assert!(used > 3000, "{used}");
    Arc::get_mut(&mut h.state).unwrap().level_limits = LevelLimits::new(20, used);

    let (status, body) = put_level_from(&h, b"b", &[]).await;
    assert_eq!(
        (status, body["error"].as_str()),
        (StatusCode::INSUFFICIENT_STORAGE, Some("levels_full"))
    );
    // What is stored already is still answered.
    assert_eq!(put_level_from(&h, &song_a, &[]).await.0, StatusCode::OK);
    assert_eq!(
        h.send(audio_request(&a, song_a.clone(), &[])).await.0,
        StatusCode::NO_CONTENT
    );
    // The host adds more.
    let host = [("x-host-passcode", HOST_PASSCODE)];
    let song_b = vec![2u8; 3000];
    assert_eq!(put_level_from(&h, &song_b, &host).await.0, StatusCode::OK);
    let b = beatmap_for(&song_b).hash_hex();
    assert_eq!(
        h.send(audio_request(&b, song_b, &host)).await.0,
        StatusCode::NO_CONTENT
    );

    // Room for a beatmap but not for its song: the song is refused.
    let used = h.state.store.levels_bytes().await.unwrap();
    Arc::get_mut(&mut h.state).unwrap().level_limits = LevelLimits::new(20, used + 1000);
    let song_c = vec![3u8; 3000];
    assert_eq!(put_level_from(&h, &song_c, &[]).await.0, StatusCode::OK);
    let c = beatmap_for(&song_c).hash_hex();
    let (status, _) = h.send(audio_request(&c, song_c, &[])).await;
    assert_eq!(status, StatusCode::INSUFFICIENT_STORAGE);
}

#[tokio::test]
async fn the_host_screen_is_told_which_model_wrote_the_last_brief() {
    async fn get(h: &Harness, passcode: Option<&str>) -> (StatusCode, Vec<u8>) {
        let mut request = Request::builder().uri("/api/host/llm");
        if let Some(passcode) = passcode {
            request = request.header("x-host-passcode", passcode);
        }
        h.send(request.body(Body::empty()).unwrap()).await
    }
    // With the real services: nothing until a brief is written, then who wrote it.
    let mut h = Harness::build(false, false);
    let url = fake_services(200).await;
    let providers = beatmint_server::providers::Providers::at(&url);
    Arc::get_mut(&mut h.state).unwrap().providers = Some(providers);
    assert_eq!(get(&h, None).await.0, StatusCode::UNAUTHORIZED);
    let (status, body) = get(&h, Some(HOST_PASSCODE)).await;
    let body: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({ "order": ["Claude"], "brief": null }));
    let (status, _) = make_song(&h, "synthwave night drive").await;
    assert_eq!(status, StatusCode::OK);
    let (_, body) = get(&h, Some(HOST_PASSCODE)).await;
    let body: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body["brief"]["provider"], "Claude");
    assert_eq!(body["brief"]["model"], "claude-haiku-5-5");
    assert!(body["brief"]["seconds"].is_number());
    // Only who and how long: nothing of the prompt or the brief itself.
    assert_eq!(body["brief"]["skipped"], json!([]));
    assert_eq!(body["brief"].as_object().unwrap().len(), 5);

    // With MOCK_AI no model is asked, and the screen is told nothing.
    let h = Harness::new(false);
    let (_, body) = get(&h, Some(HOST_PASSCODE)).await;
    let body: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body, json!({ "order": null, "brief": null }));
}
