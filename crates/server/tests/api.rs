//! The HTTP API end to end, with the chain replaced by fixed answers.

use alloy_primitives::{Address, B256, Signature, address};
use axum::body::Body;
use axum::http::{Request, StatusCode};
use beatmint_engine::beatmap::FORMAT;
use beatmint_engine::{Beatmap, Difficulty, Note, judge_log};
use beatmint_server::chain::{Chain, PlayInfo};
use beatmint_server::config::{ChainConfig, Config};
use beatmint_server::signer::{ScoreSigner, ScoreTicket, digest};
use beatmint_server::store::Store;
use beatmint_server::{AppState, app};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};
use tower::ServiceExt;

/// Anvil's first well-known test key. Public; never holds real funds.
const TEST_KEY: &str = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const ALICE: Address = address!("0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
const BOB: Address = address!("0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC");
const VAULT: Address = address!("0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0");
const CHAIN_TIME: u64 = 1_900_000_000;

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

struct Harness {
    state: Arc<AppState>,
    hash: String,
}

fn play(player: Address, hash: B256) -> PlayInfo {
    PlayInfo {
        player,
        level_id: 1,
        scored: false,
        round_open: true,
        beatmap_hash: hash,
        chain_time: CHAIN_TIME,
    }
}

impl Harness {
    fn new(with_chain: bool) -> Harness {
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
        plays.insert(5, play(ALICE, B256::repeat_byte(7)));
        plays.insert(6, play(ALICE, hash));
        let chain = ChainConfig {
            rpc_url: "http://unused".into(),
            chain_id: 31337,
            usdt: Address::ZERO,
            levels: Address::ZERO,
            vault: VAULT,
            explorer_url: String::new(),
            tx_type: "auto".into(),
        };
        let state = Arc::new(AppState {
            config: Config {
                port: 0,
                data_dir: dir.clone(),
                public_base_url: "http://test.local".into(),
                score_ttl_seconds: 600,
                chain: with_chain.then_some(chain),
            },
            store: Store::new(dir),
            chain: with_chain.then(|| Chain::Fixed(plays)),
            signer: with_chain.then(|| ScoreSigner::from_hex(TEST_KEY).unwrap()),
            scoring: tokio::sync::Mutex::new(()),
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

    async fn score(
        &self,
        play_id: u64,
        player: Address,
        log: Vec<Value>,
        extra: Value,
    ) -> (StatusCode, Value) {
        let mut body =
            json!({ "playId": play_id, "levelId": 1, "player": player, "inputLog": log });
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
            json!({ "title": "  Neon\u{7} Run  ", "beatmap": beatmap() }),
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
    assert_eq!(
        h.send(upload("audio/mpeg", b"first")).await.0,
        StatusCode::NO_CONTENT
    );
    // A second upload cannot replace the audio of an existing level.
    assert_eq!(
        h.send(upload("audio/wav", b"second")).await.0,
        StatusCode::NO_CONTENT
    );
    let (status, bytes) = h.get(&format!("{base}/audio")).await;
    assert_eq!(
        (status, bytes.as_slice()),
        (StatusCode::OK, b"first".as_slice())
    );

    let (_, bytes) = h.get(&format!("{base}/metadata.json")).await;
    let meta: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(meta["name"], "Neon Run");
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
        let (status, body) = h.score(play_id, player, log(), json!({})).await;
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
async fn config_exposes_addresses_but_no_key() {
    let h = Harness::new(true);
    let (_, bytes) = h.get("/api/config").await;
    let text = String::from_utf8(bytes).unwrap();
    let config: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(config["chain"]["chainId"], 31337);
    assert_eq!(config["chain"]["txType"], "auto");
    assert_eq!(
        config["chain"]["scoreSigner"],
        "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"
    );
    assert!(!text.contains(&TEST_KEY[2..]));
}
