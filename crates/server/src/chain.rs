//! Read-only view of the contracts: just enough to know what a paid play is for.

use crate::config::ChainConfig;
use alloy_primitives::{Address, B256, U256};
use alloy_sol_types::{SolCall, sol};
use serde_json::{Value, json};
use std::collections::HashMap;

sol! {
    function plays(uint256 playId) external view returns (address player, uint64 levelId, uint32 round, bool scored);
    function currentRound(uint256 levelId) external view returns (uint256);
    function beatmapHashOf(uint256 levelId) external view returns (bytes32);
}

/// What the vault recorded when the player paid, plus the level's state right now.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlayInfo {
    /// Zero address when the play id does not exist.
    pub player: Address,
    pub level_id: u64,
    pub scored: bool,
    /// The round of its level the play was paid in.
    pub round: u64,
    /// False once the round the play belongs to has been closed.
    pub round_open: bool,
    pub beatmap_hash: B256,
    /// Timestamp of the latest block; signature deadlines are counted from it.
    pub chain_time: u64,
}

pub enum Chain {
    Rpc {
        http: reqwest::Client,
        config: ChainConfig,
        /// What `level_for_raid` last heard about each level, and when.
        levels: LevelCache,
    },
    /// Fixed answers, for tests.
    Fixed(HashMap<u64, PlayInfo>),
}

impl Chain {
    pub fn rpc(config: ChainConfig) -> Chain {
        Chain::Rpc {
            http: reqwest::Client::new(),
            config,
            levels: Default::default(),
        }
    }

    /// The same as `level`, for the screens that ask again and again (the raid's stream of
    /// every viewer looks every few seconds): one answer is shared for `LEVEL_FRESH`, and
    /// "no such level" for `NO_LEVEL_FRESH`, so a browser still asking for a level of
    /// another deployment costs the chain one question in that time, not one a second.
    pub async fn level_for_raid(&self, level_id: u64) -> Result<Option<LevelNow>, String> {
        let Chain::Rpc { levels, .. } = self else {
            return self.level(level_id).await;
        };
        let known = levels
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .get(&level_id)
            .cloned();
        if let Some((at, level)) = known {
            let fresh = match level {
                Some(_) => LEVEL_FRESH,
                None => NO_LEVEL_FRESH,
            };
            if at.elapsed() < fresh {
                return Ok(level);
            }
        }
        let level = self.level(level_id).await?;
        levels
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .insert(level_id, (std::time::Instant::now(), level.clone()));
        Ok(level)
    }

    pub async fn play(&self, play_id: u64) -> Result<PlayInfo, String> {
        let (http, config) = match self {
            Chain::Fixed(plays) => {
                return Ok(plays.get(&play_id).cloned().unwrap_or(PlayInfo {
                    player: Address::ZERO,
                    level_id: 0,
                    scored: false,
                    round: 0,
                    round_open: false,
                    beatmap_hash: B256::ZERO,
                    chain_time: 0,
                }));
            }
            Chain::Rpc { http, config, .. } => (http, config),
        };
        let call = |to: Address, data: Vec<u8>| {
            rpc(
                http,
                &config.rpc_url,
                "eth_call",
                json!([{ "to": to, "data": hex(&data) }, "latest"]),
            )
        };

        let raw = call(
            config.vault,
            playsCall {
                playId: U256::from(play_id),
            }
            .abi_encode(),
        )
        .await?;
        let play =
            playsCall::abi_decode_returns(&unhex(&raw)?).map_err(|e| format!("plays(): {e}"))?;
        let level = U256::from(play.levelId);

        let raw = call(
            config.vault,
            currentRoundCall { levelId: level }.abi_encode(),
        )
        .await?;
        let current = currentRoundCall::abi_decode_returns(&unhex(&raw)?)
            .map_err(|e| format!("currentRound(): {e}"))?;

        let raw = call(
            config.levels,
            beatmapHashOfCall { levelId: level }.abi_encode(),
        )
        .await?;
        let beatmap_hash = beatmapHashOfCall::abi_decode_returns(&unhex(&raw)?)
            .map_err(|e| format!("beatmapHashOf(): {e}"))?;

        let block = rpc(
            http,
            &config.rpc_url,
            "eth_getBlockByNumber",
            json!(["latest", false]),
        )
        .await?;
        let chain_time = block
            .get("timestamp")
            .and_then(Value::as_str)
            .and_then(|t| u64::from_str_radix(t.trim_start_matches("0x"), 16).ok())
            .ok_or("latest block has no timestamp")?;

        Ok(PlayInfo {
            player: play.player,
            level_id: play.levelId,
            scored: play.scored,
            round: u64::from(play.round),
            round_open: U256::from(play.round) == current,
            beatmap_hash,
            chain_time,
        })
    }
}

/// A level as the chain has it right now.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LevelNow {
    /// The round being played.
    pub round: u64,
    pub beatmap_hash: B256,
}

impl Chain {
    /// The level's current round and beatmap. None when there is no such level.
    pub async fn level(&self, level_id: u64) -> Result<Option<LevelNow>, String> {
        let (http, config) = match self {
            // The fixed chain knows a level by the open plays it holds for it. Among plays of
            // the same round the lowest play id speaks for the level, so the answer never
            // depends on the order a HashMap happens to hand its entries out in.
            Chain::Fixed(plays) => {
                return Ok(plays
                    .iter()
                    .filter(|(_, play)| play.level_id == level_id && play.round_open)
                    .max_by_key(|(id, play)| (play.round, std::cmp::Reverse(**id)))
                    .map(|(_, play)| LevelNow {
                        round: play.round,
                        beatmap_hash: play.beatmap_hash,
                    }));
            }
            Chain::Rpc { http, config, .. } => (http, config),
        };
        let level = U256::from(level_id);
        let call = |to: Address, data: Vec<u8>| {
            rpc(
                http,
                &config.rpc_url,
                "eth_call",
                json!([{ "to": to, "data": hex(&data) }, "latest"]),
            )
        };
        // A level that was never minted has no beatmap hash: the call reverts or is zero.
        // Anything else that goes wrong (the RPC is down, or says "rate limit exceeded") is
        // not "no such level": saying so told every screen its level was gone.
        let raw = match call(
            config.levels,
            beatmapHashOfCall { levelId: level }.abi_encode(),
        )
        .await
        {
            Ok(raw) => raw,
            Err(e) if is_revert(&e) => return Ok(None),
            Err(e) => return Err(e),
        };
        let beatmap_hash = beatmapHashOfCall::abi_decode_returns(&unhex(&raw)?)
            .map_err(|e| format!("beatmapHashOf(): {e}"))?;
        if beatmap_hash == B256::ZERO {
            return Ok(None);
        }
        let raw = call(
            config.vault,
            currentRoundCall { levelId: level }.abi_encode(),
        )
        .await?;
        let current = currentRoundCall::abi_decode_returns(&unhex(&raw)?)
            .map_err(|e| format!("currentRound(): {e}"))?;
        Ok(Some(LevelNow {
            round: u64::try_from(current).map_err(|_| "currentRound(): too large")?,
            beatmap_hash,
        }))
    }
}

type LevelCache =
    std::sync::Arc<std::sync::Mutex<HashMap<u64, (std::time::Instant, Option<LevelNow>)>>>;
const LEVEL_FRESH: std::time::Duration = std::time::Duration::from_secs(3);
const NO_LEVEL_FRESH: std::time::Duration = std::time::Duration::from_secs(30);

/// True when an RPC error says the call itself reverted, not that the RPC could not answer.
pub(crate) fn is_revert(error: &str) -> bool {
    error.to_lowercase().contains("revert")
}

/// The seconds a "rate limit exceeded" answer (-32005) asks us to wait, if that is what it is.
fn retry_after(error: &Value) -> Option<std::time::Duration> {
    if error["code"].as_i64() != Some(-32005) {
        return None;
    }
    let seconds = error["data"]["retryAfter"].as_f64().unwrap_or(1.0);
    Some(std::time::Duration::from_secs_f64(
        seconds.clamp(0.0, LONGEST_RETRY_WAIT),
    ))
}
/// Never wait longer than this for one retry, whatever the RPC asks.
const LONGEST_RETRY_WAIT: f64 = 10.0;
/// How many times a rate-limited request is asked again before it fails.
const RATE_LIMIT_RETRIES: usize = 2;

pub(crate) fn hex(bytes: &[u8]) -> String {
    alloy_primitives::hex::encode_prefixed(bytes)
}

pub(crate) fn unhex(value: &Value) -> Result<Vec<u8>, String> {
    let text = value.as_str().ok_or("RPC result is not a hex string")?;
    alloy_primitives::hex::decode(text).map_err(|e| format!("RPC result is not hex: {e}"))
}

pub(crate) async fn rpc(
    http: &reqwest::Client,
    url: &str,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    let body = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
    let mut tries = 0;
    loop {
        let response: Value = http
            .post(url)
            .json(&body)
            .timeout(std::time::Duration::from_secs(10))
            .send()
            .await
            .map_err(|e| format!("chain RPC unreachable: {e}"))?
            .json()
            .await
            .map_err(|e| format!("chain RPC sent a bad reply: {e}"))?;
        if let Some(error) = response.get("error") {
            // "Rate limit exceeded": wait as long as it asks, then ask again, before giving up.
            if let Some(wait) = retry_after(error).filter(|_| tries < RATE_LIMIT_RETRIES) {
                tries += 1;
                eprintln!("chain RPC rate limit on {method}: waiting {wait:?} (try {tries})");
                tokio::time::sleep(wait).await;
                continue;
            }
            return Err(format!("chain RPC error on {method}: {error}"));
        }
        return response
            .get("result")
            .cloned()
            .ok_or_else(|| format!("chain RPC gave no result for {method}"));
    }
}

#[cfg(test)]
mod rate_limit_tests {
    use super::*;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// An RPC that answers each request with the next of `answers` (the last one for ever),
    /// and counts the requests.
    async fn rpc_server(answers: Vec<Value>) -> (String, Arc<AtomicUsize>) {
        let asked = Arc::new(AtomicUsize::new(0));
        let count = asked.clone();
        let app = axum::Router::new().route(
            "/",
            axum::routing::post(move || {
                let n = count.fetch_add(1, Ordering::SeqCst);
                let answer = answers[n.min(answers.len() - 1)].clone();
                async move { axum::Json(answer) }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (url, asked)
    }

    fn limited() -> Value {
        json!({ "jsonrpc": "2.0", "id": 1, "error": { "code": -32005, "data": { "retryAfter": 0.01 }, "message": "Rate limit exceeded" } })
    }

    fn result(value: &str) -> Value {
        json!({ "jsonrpc": "2.0", "id": 1, "result": value })
    }

    fn config(rpc_url: String) -> ChainConfig {
        ChainConfig {
            rpc_url,
            public_rpc_url: String::new(),
            chain_id: 96,
            usdt: Address::repeat_byte(1),
            levels: Address::repeat_byte(2),
            vault: Address::repeat_byte(3),
            explorer_url: String::new(),
            tx_type: "legacy".into(),
            sponsored: true,
        }
    }

    #[tokio::test]
    async fn a_rate_limited_request_waits_and_is_asked_again() {
        let (url, asked) = rpc_server(vec![limited(), limited(), result("0x60")]).await;
        let http = reqwest::Client::new();
        assert_eq!(
            rpc(&http, &url, "eth_chainId", json!([])).await.unwrap(),
            "0x60"
        );
        assert_eq!(asked.load(Ordering::SeqCst), 3);

        // It gives up after two more tries, and says what the RPC said.
        let (url, asked) = rpc_server(vec![limited()]).await;
        let error = rpc(&http, &url, "eth_gasPrice", json!([]))
            .await
            .unwrap_err();
        assert!(error.contains("Rate limit exceeded"), "{error}");
        assert_eq!(asked.load(Ordering::SeqCst), 1 + RATE_LIMIT_RETRIES);
        // However long the RPC asks for, one wait is ten seconds at most.
        let long = json!({ "code": -32005, "data": { "retryAfter": 600 } });
        assert_eq!(retry_after(&long), Some(std::time::Duration::from_secs(10)));
        assert_eq!(
            retry_after(&json!({ "code": 3, "message": "execution reverted" })),
            None
        );
    }

    #[tokio::test]
    async fn a_chain_that_cannot_answer_is_not_a_level_that_does_not_exist() {
        // Rate limited for good: an error, where this used to say "no such level".
        let (url, _) = rpc_server(vec![limited()]).await;
        let chain = Chain::rpc(config(url));
        assert!(chain.level(1).await.unwrap_err().contains("Rate limit"));
        // A revert is a level that was never minted.
        let reverted = json!({ "jsonrpc": "2.0", "id": 1, "error": { "code": 3, "message": "execution reverted", "data": "0x" } });
        let (url, _) = rpc_server(vec![reverted]).await;
        assert_eq!(Chain::rpc(config(url)).level(7).await.unwrap(), None);
    }

    #[tokio::test]
    async fn the_raids_screens_share_one_answer_about_a_level() {
        let hash = format!("{:#x}", B256::repeat_byte(9));
        let round = format!("{:#x}", B256::from(U256::from(2)));
        let (url, asked) = rpc_server(vec![result(&hash), result(&round)]).await;
        let chain = Chain::rpc(config(url));
        let level = chain.level_for_raid(1).await.unwrap().unwrap();
        assert_eq!(level.beatmap_hash, B256::repeat_byte(9));
        // Every viewer's stream asks again within seconds: the chain is not asked.
        for _ in 0..20 {
            assert_eq!(chain.level_for_raid(1).await.unwrap(), Some(level.clone()));
        }
        assert_eq!(asked.load(Ordering::SeqCst), 2);

        // A level that is not there is remembered too (a browser that kept another
        // deployment's level asks once a second).
        let zero = format!("{:#x}", B256::ZERO);
        let (url, asked) = rpc_server(vec![result(&zero)]).await;
        let chain = Chain::rpc(config(url));
        for _ in 0..20 {
            assert_eq!(chain.level_for_raid(5).await.unwrap(), None);
        }
        assert_eq!(asked.load(Ordering::SeqCst), 1);
    }
}
