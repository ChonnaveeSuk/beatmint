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
    },
    /// Fixed answers, for tests.
    Fixed(HashMap<u64, PlayInfo>),
}

impl Chain {
    pub fn rpc(config: ChainConfig) -> Chain {
        Chain::Rpc {
            http: reqwest::Client::new(),
            config,
        }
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
            Chain::Rpc { http, config } => (http, config),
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
            Chain::Rpc { http, config } => (http, config),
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
        let Ok(raw) = call(
            config.levels,
            beatmapHashOfCall { levelId: level }.abi_encode(),
        )
        .await
        else {
            return Ok(None);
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
        return Err(format!("chain RPC error on {method}: {error}"));
    }
    response
        .get("result")
        .cloned()
        .ok_or_else(|| format!("chain RPC gave no result for {method}"))
}
