//! BeatMint server: stores levels and signs scores it has recomputed itself.

pub mod chain;
pub mod config;
pub mod signer;
pub mod store;

use alloy_primitives::{Address, keccak256};
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use beatmint_engine::{Beatmap, InputEvent, Summary, replay_log};
use chain::Chain;
use config::Config;
use serde::{Deserialize, Serialize};
use serde_json::json;
use signer::{ScoreSigner, ScoreTicket};
use std::sync::Arc;
use store::{ScoreRecord, Store, is_hash};

const MAX_AUDIO_BYTES: usize = 30 * 1024 * 1024;
const MAX_TITLE_CHARS: usize = 80;

pub struct AppState {
    pub config: Config,
    pub store: Store,
    pub chain: Option<Chain>,
    pub signer: Option<ScoreSigner>,
    /// One score request at a time, so two requests for one play cannot both be signed.
    pub scoring: tokio::sync::Mutex<()>,
}

/// An error the browser can show: a stable `error` code and a readable `message`.
pub struct ApiError(StatusCode, &'static str, String);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "error": self.1, "message": self.2 }))).into_response()
    }
}

fn bad(code: &'static str, message: impl Into<String>) -> ApiError {
    ApiError(StatusCode::BAD_REQUEST, code, message.into())
}

fn internal(e: impl std::fmt::Display) -> ApiError {
    eprintln!("internal error: {e}");
    ApiError(
        StatusCode::INTERNAL_SERVER_ERROR,
        "internal",
        "the server could not complete the request".into(),
    )
}

pub fn app(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/api/health", get(health))
        .route("/api/config", get(public_config))
        .route("/api/levels/{hash}/beatmap", put(put_beatmap))
        .route(
            "/api/levels/{hash}/audio",
            put(put_audio)
                .layer(DefaultBodyLimit::max(MAX_AUDIO_BYTES))
                .get(get_audio),
        )
        .route("/api/levels/{hash}/{file}", get(get_level_file))
        .route("/api/scores", post(post_score))
        .with_state(state)
}

async fn health() -> String {
    format!("ok engine={}", beatmint_engine::ENGINE_VERSION)
}

/// What the browser needs to talk to the chain. Nothing here is secret.
async fn public_config(State(state): State<Arc<AppState>>) -> Json<serde_json::Value> {
    let chain = state.config.chain.as_ref().map(|chain| {
        json!({
            "chainId": chain.chain_id,
            "rpcUrl": chain.rpc_url,
            "explorerUrl": chain.explorer_url,
            "txType": chain.tx_type,
            "usdt": chain.usdt,
            "levels": chain.levels,
            "vault": chain.vault,
            "scoreSigner": state.signer.as_ref().map(ScoreSigner::address),
        })
    });
    Json(json!({ "publicBaseUrl": state.config.public_base_url, "chain": chain }))
}

fn checked_hash(hash: &str) -> Result<&str, ApiError> {
    if is_hash(hash) {
        Ok(hash)
    } else {
        Err(bad(
            "bad_hash",
            "level hash must be 0x followed by 64 lowercase hex digits",
        ))
    }
}

#[derive(Deserialize)]
struct LevelUpload {
    title: String,
    beatmap: Beatmap,
}

async fn put_beatmap(
    State(state): State<Arc<AppState>>,
    Path(hash): Path<String>,
    Json(upload): Json<LevelUpload>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let hash = checked_hash(&hash)?;
    upload
        .beatmap
        .validate()
        .map_err(|e| bad("bad_beatmap", e.to_string()))?;
    if upload.beatmap.hash_hex() != hash {
        return Err(bad(
            "hash_mismatch",
            "the beatmap does not hash to the address it was uploaded to",
        ));
    }
    let title: String = upload
        .title
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_TITLE_CHARS)
        .collect();
    if title.is_empty() {
        return Err(bad("bad_title", "the level needs a title"));
    }
    state
        .store
        .save_level(hash, &title, &upload.beatmap)
        .await
        .map_err(internal)?;
    Ok(Json(
        json!({ "tokenUri": format!("{}/api/levels/{hash}/metadata.json", state.config.public_base_url) }),
    ))
}

async fn put_audio(
    State(state): State<Arc<AppState>>,
    Path(hash): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<StatusCode, ApiError> {
    let hash = checked_hash(&hash)?;
    let kind = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    // Only a plain audio type is ever echoed back to browsers.
    let plain = kind.starts_with("audio/")
        && kind.len() <= 40
        && kind
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"/-+.".contains(&b));
    if !plain {
        return Err(bad(
            "bad_audio_type",
            "Content-Type must be an audio type such as audio/mpeg",
        ));
    }
    if body.is_empty() {
        return Err(bad("empty_audio", "the audio upload is empty"));
    }
    match state
        .store
        .save_audio(hash, kind, &body)
        .await
        .map_err(internal)?
    {
        true => Ok(StatusCode::NO_CONTENT),
        false => Err(ApiError(
            StatusCode::NOT_FOUND,
            "unknown_level",
            "upload the beatmap before the audio".into(),
        )),
    }
}

/// The static `/audio` route shadows `/{file}`, so its GET is wired here.
async fn get_audio(
    state: State<Arc<AppState>>,
    Path(hash): Path<String>,
) -> Result<Response, ApiError> {
    get_level_file(state, Path((hash, "audio".to_string()))).await
}

async fn get_level_file(
    State(state): State<Arc<AppState>>,
    Path((hash, file)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let hash = checked_hash(&hash)?;
    let missing = || {
        ApiError(
            StatusCode::NOT_FOUND,
            "unknown_level",
            "no such level on this server".into(),
        )
    };
    let base = format!("{}/api/levels/{hash}", state.config.public_base_url);
    match file.as_str() {
        "beatmap.json" => Ok(Json(
            state
                .store
                .beatmap(hash)
                .await
                .map_err(internal)?
                .ok_or_else(missing)?,
        )
        .into_response()),
        "metadata.json" => {
            let meta = state
                .store
                .meta(hash)
                .await
                .map_err(internal)?
                .ok_or_else(missing)?;
            let beatmap = state
                .store
                .beatmap(hash)
                .await
                .map_err(internal)?
                .ok_or_else(missing)?;
            Ok(Json(json!({
                "name": meta.title,
                "description": "A BeatMint rhythm level.",
                "beatmap_hash": hash,
                "beatmap": format!("{base}/beatmap.json"),
                "animation_url": meta.audio_type.as_ref().map(|_| format!("{base}/audio")),
                "attributes": [
                    { "trait_type": "Difficulty", "value": beatmap.difficulty },
                    { "trait_type": "BPM", "value": beatmap.bpm_x100 / 100 },
                    { "trait_type": "Notes", "value": beatmap.notes.len() },
                ],
            }))
            .into_response())
        }
        "audio" => {
            let (kind, bytes) = state
                .store
                .audio(hash)
                .await
                .map_err(internal)?
                .ok_or_else(missing)?;
            Ok((
                [
                    (header::CONTENT_TYPE, kind),
                    (
                        header::CACHE_CONTROL,
                        "public, max-age=31536000, immutable".into(),
                    ),
                ],
                bytes,
            )
                .into_response())
        }
        _ => Err(missing()),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScoreRequest {
    pub play_id: u64,
    pub level_id: u64,
    pub player: Address,
    pub input_log: Vec<InputEvent>,
    /// The browser's own word on how the run was made; both must be false.
    #[serde(default)]
    pub auto: bool,
    #[serde(default)]
    pub debug: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScoreResponse {
    pub play_id: u64,
    pub level_id: u64,
    pub score: u64,
    pub deadline: u64,
    /// 0x-prefixed 65-byte signature for `ArcadeVault.submitScore`.
    pub signature: String,
    pub summary: Summary,
}

async fn post_score(
    State(state): State<Arc<AppState>>,
    Json(request): Json<ScoreRequest>,
) -> Result<Json<ScoreResponse>, ApiError> {
    let refuse = |status, code, message: &str| ApiError(status, code, message.to_string());
    if request.auto || request.debug {
        return Err(refuse(
            StatusCode::UNPROCESSABLE_ENTITY,
            "not_a_real_play",
            "AUTO PLAY and debug-mode runs cannot be submitted",
        ));
    }
    let (Some(chain), Some(signer), Some(chain_config)) =
        (&state.chain, &state.signer, &state.config.chain)
    else {
        return Err(refuse(
            StatusCode::SERVICE_UNAVAILABLE,
            "chain_not_configured",
            "this server has no contracts or score signer configured",
        ));
    };

    let _one_at_a_time = state.scoring.lock().await;

    let play = chain.play(request.play_id).await.map_err(|e| {
        eprintln!("chain read failed: {e}");
        refuse(
            StatusCode::BAD_GATEWAY,
            "chain_unreachable",
            "could not read the play from the chain; try again",
        )
    })?;
    if play.player == Address::ZERO {
        return Err(refuse(
            StatusCode::NOT_FOUND,
            "unknown_play",
            "this play id has not been paid for",
        ));
    }
    if play.player != request.player {
        return Err(refuse(
            StatusCode::FORBIDDEN,
            "not_your_play",
            "this play was paid for by another wallet",
        ));
    }
    if play.level_id != request.level_id {
        return Err(bad(
            "wrong_level",
            "this play was paid for a different level",
        ));
    }
    if play.scored {
        return Err(refuse(
            StatusCode::CONFLICT,
            "already_scored",
            "a score was already submitted for this play",
        ));
    }
    if !play.round_open {
        return Err(refuse(
            StatusCode::CONFLICT,
            "round_over",
            "the round this play belongs to has been closed",
        ));
    }

    let hash = format!("{:#x}", play.beatmap_hash);
    let beatmap = state
        .store
        .beatmap(&hash)
        .await
        .map_err(internal)?
        .ok_or_else(|| {
            refuse(
                StatusCode::NOT_FOUND,
                "unknown_level",
                "this server does not hold the level's beatmap",
            )
        })?;

    // The score is whatever the engine says the inputs earn; the browser's own total is never asked for.
    let replay = replay_log(&beatmap, &request.input_log).map_err(|e| {
        ApiError(
            StatusCode::UNPROCESSABLE_ENTITY,
            "bad_input_log",
            e.to_string(),
        )
    })?;
    if replay.looks_automated() {
        return Err(refuse(
            StatusCode::UNPROCESSABLE_ENTITY,
            "not_a_real_play",
            "this run is timed too exactly to be played by hand",
        ));
    }
    let score = u64::from(replay.summary.score);

    // One run per paid play: the first log received is the one that counts.
    let scope = format!("{}-{:#x}", chain_config.chain_id, chain_config.vault);
    let log_hash = format!(
        "{:#x}",
        keccak256(serde_json::to_vec(&request.input_log).map_err(internal)?)
    );
    match state
        .store
        .score(&scope, request.play_id)
        .await
        .map_err(internal)?
    {
        Some(earlier) if earlier.log_hash != log_hash => {
            return Err(refuse(
                StatusCode::CONFLICT,
                "play_already_used",
                "a different run was already scored for this play",
            ));
        }
        Some(_) => {}
        None => state
            .store
            .save_score(&scope, request.play_id, &ScoreRecord { log_hash, score })
            .await
            .map_err(internal)?,
    }

    let wall_clock = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let ticket = ScoreTicket {
        play_id: request.play_id,
        player: request.player,
        level_id: request.level_id,
        score,
        // The contract compares against block time, which can run ahead of this machine's clock.
        deadline: wall_clock.max(play.chain_time) + state.config.score_ttl_seconds,
    };
    let signature = signer
        .sign(&ticket, chain_config.chain_id, chain_config.vault)
        .map_err(internal)?;
    Ok(Json(ScoreResponse {
        play_id: ticket.play_id,
        level_id: ticket.level_id,
        score,
        deadline: ticket.deadline,
        signature: alloy_primitives::hex::encode_prefixed(signature),
        summary: replay.summary,
    }))
}
