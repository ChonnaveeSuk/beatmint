//! BeatMint server: stores levels and signs scores it has recomputed itself.

pub mod ai;
pub mod announcer;
pub mod boss;
pub mod chain;
pub mod config;
pub mod gate;
pub mod host;
pub mod level_limits;
pub mod providers;
pub mod raid;
pub mod relayer;
pub mod signer;
pub mod solana;
pub mod song_limits;
pub mod store;
pub mod transcode;

use alloy_primitives::{Address, B256, Bytes as HexBytes};
use announcer::{Announcer, Slot};
use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::sse::{Event, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get, post, put};
use axum::{Json, Router};
use beatmint_engine::{Beatmap, InputEvent, Summary, replay_log};
use chain::Chain;
use config::Config;
use providers::Moment;
use relayer::{RelayCall, RelayError, Relayer};
use serde::{Deserialize, Serialize};
use serde_json::json;
use signer::{ScoreSigner, ScoreTicket};
use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;
use store::{AudioSaved, ScoreRecord, Store, is_hash};
use tokio_stream::wrappers::ReceiverStream;
use tower_http::services::{ServeDir, ServeFile};

const MAX_AUDIO_BYTES: usize = 30 * 1024 * 1024;
const MAX_TITLE_CHARS: usize = 80;
/// A level's song is stored under the hash of its beatmap and never changes: browsers and
/// a CDN may keep it for good, so fifty phones in a room do not each pull it from the server.
const LEVEL_AUDIO_CACHE: &str = "public, max-age=31536000, immutable";
/// How long making a level waits for Claude before using the built-in rewrite of the prompt.
const PLAN_WAIT: Duration = Duration::from_secs(20);
/// A boss line's voice that is not back by now is left out; the line is still shown as text.
const BOSS_VOICE_WAIT: Duration = Duration::from_secs(20);

pub struct AppState {
    pub config: Config,
    pub store: Store,
    pub chain: Option<Chain>,
    pub signer: Option<ScoreSigner>,
    /// Pays gas for guests. None when no relayer key is set: guest play is then off.
    pub relayer: Option<Relayer>,
    /// The real language model and music service. None unless both keys are set.
    pub providers: Option<providers::Providers>,
    /// Lines and voices of the announcer being made right now.
    pub announcer: Announcer,
    /// The shared boss fights of boss mode.
    pub raids: raid::Raids,
    /// The host's passcode. Without one the host screen and its routes are closed.
    pub host: host::HostGate,
    /// Mints the levels made from the host screen, as their creator. None when no key for
    /// it is set: the host then mints from a wallet in the browser.
    pub minter: Option<Relayer>,
    /// Levels the minter has minted in this run, by beatmap hash: asking twice (a second
    /// click, a retry after a lost reply) gives the same level, not a second NFT.
    pub minted: tokio::sync::Mutex<std::collections::HashMap<String, u64>>,
    /// One score request at a time, so two requests for one play cannot both be signed.
    pub scoring: tokio::sync::Mutex<()>,
    /// How many new songs players have had made from the home screen, and when.
    pub song_limits: song_limits::SongLimits,
    /// How many new levels each address has stored, and how much `levels/` may hold.
    pub level_limits: level_limits::LevelLimits,
    /// Writes mints and closed rounds to Solana devnet as memos. None unless SOLANA_MIRROR=1.
    pub solana: Option<Arc<solana::SolanaMirror>>,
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
    let web_dir = state.config.web_dir.clone();
    let router = Router::new()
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
        .route("/api/relayer", get(get_relayer))
        .route("/api/guest/setup", post(guest_setup))
        .route("/api/guest/play", post(guest_play))
        .route("/api/guest/score", post(guest_score))
        .route("/api/guest/claim", post(guest_claim))
        .route("/api/host/session", post(host_session))
        .route("/api/host/songs", post(host_song))
        .route("/api/host/llm", get(host_llm))
        .route("/api/host/mint", post(host_mint))
        .route("/api/host/close-round", post(host_close_round))
        .route("/api/raid/join", post(raid_join))
        .route("/api/raid/{level}", get(get_raid))
        .route("/api/raid/{level}/events", get(raid_events))
        .route("/api/solana/mirror", post(solana_mirror))
        .route("/api/solana/level/{level}", get(solana_level))
        .route("/api/songs", post(post_song))
        .route("/api/songs/{id}/audio", get(get_song_audio))
        .route("/api/songs/{id}/{file}", get(get_song_boss_voice))
        .route("/api/commentary", post(post_commentary))
        .route("/api/commentary/{name}/audio", get(get_commentary_audio))
        .route("/api/{*rest}", any(no_such_api))
        .route("/rpc", post(rpc_proxy))
        .with_state(state);
    match web_dir {
        // Any path that is not a file is the app itself (it routes in the browser).
        Some(dir) => router
            .fallback_service(ServeDir::new(&dir).fallback(ServeFile::new(dir.join("index.html"))))
            .layer(axum::middleware::from_fn(site_cache_headers)),
        None => router,
    }
}

/// How long a file of the site may be kept by browsers and by a CDN in front of the server.
/// None for the API, which says so itself where it matters.
pub fn site_cache_policy(path: &str) -> Option<&'static str> {
    if path.starts_with("/api/") || path == "/rpc" {
        None
    } else if path.starts_with("/assets/") {
        // The build puts a hash of the contents in every name here: a name never changes meaning.
        Some("public, max-age=31536000, immutable")
    } else if path.starts_with("/fallback/") {
        Some("public, max-age=3600")
    } else if path == "/sw.js" {
        // Never kept anywhere: with only `no-cache`, Cloudflare told browsers to keep it
        // for four hours (measured on 7 Dec 2026), and a new build would arrive late.
        Some("no-store")
    } else {
        // The page itself: always asked for again, so a new build is picked up at once.
        Some("no-cache")
    }
}

async fn site_cache_headers(
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let policy = site_cache_policy(request.uri().path());
    let mut response = next.run(request).await;
    if let Some(policy) = policy
        && response.status().is_success()
        && !response.headers().contains_key(header::CACHE_CONTROL)
    {
        response.headers_mut().insert(
            header::CACHE_CONTROL,
            header::HeaderValue::from_static(policy),
        );
    }
    response
}

fn missing() -> ApiError {
    ApiError(
        StatusCode::NOT_FOUND,
        "not_found",
        "there is nothing at this address".into(),
    )
}

async fn no_such_api() -> ApiError {
    missing()
}

/// JSON-RPC methods browsers may send through `/rpc`: reading the chain and sending
/// transactions they signed themselves. Node-control methods (`anvil_*`, `evm_*`) are never
/// passed on. Methods that use accounts unlocked on the node (anvil's test wallets) are
/// passed on only for `direct` requests, not ones that arrived through a tunnel or proxy.
pub fn rpc_method_allowed(method: &str, direct: bool) -> bool {
    const NODE_ACCOUNTS: [&str; 3] = ["eth_sendTransaction", "eth_accounts", "personal_sign"];
    if NODE_ACCOUNTS.contains(&method) || method.starts_with("eth_sign") {
        return direct;
    }
    method.starts_with("eth_") || matches!(method, "net_version" | "web3_clientVersion")
}

/// True when nothing on the way added a forwarding header, as a tunnel or reverse proxy does.
fn came_direct(headers: &HeaderMap) -> bool {
    [
        "cf-connecting-ip",
        "x-forwarded-for",
        "x-real-ip",
        "forwarded",
    ]
    .iter()
    .all(|name| !headers.contains_key(*name))
}

/// `POST /rpc`: forwards JSON-RPC to the chain when PUBLIC_RPC_URL=/rpc, for a chain that
/// phones cannot reach themselves (anvil on this machine).
async fn rpc_proxy(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(body): Json<serde_json::Value>,
) -> Result<Response, ApiError> {
    let direct = came_direct(&headers);
    static CLIENT: std::sync::LazyLock<reqwest::Client> =
        std::sync::LazyLock::new(reqwest::Client::new);
    let chain = state
        .config
        .chain
        .as_ref()
        .filter(|chain| chain.public_rpc_url == "/rpc")
        .ok_or_else(missing)?;
    let calls = match &body {
        serde_json::Value::Array(calls) => calls.iter().collect::<Vec<_>>(),
        call => vec![call],
    };
    if calls.is_empty() || calls.len() > 50 {
        return Err(bad("bad_rpc", "send between 1 and 50 calls"));
    }
    for call in calls {
        let method = call["method"].as_str().unwrap_or("");
        if !rpc_method_allowed(method, direct) {
            return Err(ApiError(
                StatusCode::FORBIDDEN,
                "rpc_method_not_allowed",
                format!("{method:?} cannot be called through this server"),
            ));
        }
    }
    let unreachable = |e: reqwest::Error| {
        eprintln!("rpc proxy failed: {e}");
        ApiError(
            StatusCode::BAD_GATEWAY,
            "chain_unreachable",
            "could not reach the chain".into(),
        )
    };
    let reply = CLIENT
        .post(&chain.rpc_url)
        .json(&body)
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .map_err(unreachable)?;
    let bytes = reply.bytes().await.map_err(unreachable)?;
    Ok(([(header::CONTENT_TYPE, "application/json")], bytes).into_response())
}

async fn health() -> String {
    format!("ok engine={}", beatmint_engine::ENGINE_VERSION)
}

/// Who is asking, for counting wrong passcodes. Behind a tunnel or a proxy on this machine
/// every connection comes from this machine, so there the forwarding header is believed;
/// a header sent straight to the server by someone else is not.
struct Peer(Option<std::net::SocketAddr>);

impl<S: Send + Sync> axum::extract::FromRequestParts<S> for Peer {
    type Rejection = Infallible;

    async fn from_request_parts(
        parts: &mut axum::http::request::Parts,
        _state: &S,
    ) -> Result<Self, Self::Rejection> {
        let peer = parts
            .extensions
            .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>();
        Ok(Peer(peer.map(|info| info.0)))
    }
}

pub fn client_ip(headers: &HeaderMap, peer: Option<std::net::SocketAddr>) -> std::net::IpAddr {
    let peer = peer.map(|address| address.ip());
    if peer.is_none_or(|ip| ip.is_loopback()) {
        for name in ["cf-connecting-ip", "x-forwarded-for"] {
            let forwarded = headers
                .get(name)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.split(',').next())
                .and_then(|first| first.trim().parse().ok());
            if let Some(ip) = forwarded {
                return ip;
            }
        }
    }
    peer.unwrap_or(std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST))
}

/// Lets the request through only with the host's passcode, sent as `x-host-passcode`.
/// The passcode itself is never logged and never echoed.
fn host_only(state: &AppState, headers: &HeaderMap, peer: &Peer) -> Result<(), ApiError> {
    // Bytes, not `to_str`: a passcode with Thai letters arrives as UTF-8.
    let given = headers
        .get("x-host-passcode")
        .and_then(|value| std::str::from_utf8(value.as_bytes()).ok())
        .map(str::trim);
    let from = client_ip(headers, peer.0);
    match state.host.check(from, given, std::time::Instant::now()) {
        Ok(()) => Ok(()),
        Err(host::Refusal::Off) => Err(ApiError(
            StatusCode::SERVICE_UNAVAILABLE,
            "host_off",
            "the host screen is closed: HOST_PASSCODE is not set on the server".into(),
        )),
        Err(host::Refusal::Wrong) => Err(ApiError(
            StatusCode::UNAUTHORIZED,
            "wrong_passcode",
            "that is not the host passcode".into(),
        )),
        Err(host::Refusal::Blocked(seconds)) => {
            eprintln!(
                "host passcode: {from} is shut out for {seconds} s after too many wrong tries"
            );
            Err(ApiError(
                StatusCode::TOO_MANY_REQUESTS,
                "passcode_blocked",
                format!("too many wrong passcodes; try again in {seconds} seconds"),
            ))
        }
    }
}

/// `POST /api/host/session`: 204 when the passcode is right. The host screen asks this
/// before it shows anything.
async fn host_session(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    peer: Peer,
) -> Result<StatusCode, ApiError> {
    host_only(&state, &headers, &peer)?;
    Ok(StatusCode::NO_CONTENT)
}

/// `POST /api/host/songs`: a song for the room, made at the server's cost.
async fn host_song(
    state: State<Arc<AppState>>,
    headers: HeaderMap,
    peer: Peer,
    body: Bytes,
) -> Result<Response, ApiError> {
    // The passcode is looked at before the body, so a stranger learns nothing from either.
    host_only(&state, &headers, &peer)?;
    let request: SongRequest =
        serde_json::from_slice(&body).map_err(|_| bad("bad_request", "send a prompt"))?;
    make_song(state.0, request.prompt, Asker::Host).await
}

/// `GET /api/host/llm`: which language model wrote the last brief of a song, for the host
/// screen. `brief` is null until one has been written (and always with MOCK_AI).
async fn host_llm(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    peer: Peer,
) -> Result<Json<serde_json::Value>, ApiError> {
    host_only(&state, &headers, &peer)?;
    let live = (!state.config.mock_ai)
        .then_some(state.providers.as_ref())
        .flatten();
    Ok(Json(json!({
        "order": live.map(|providers| {
            providers.llms().into_iter().map(|llm| llm.name()).collect::<Vec<_>>()
        }),
        "brief": live.and_then(|providers| providers.last_brief()),
    })))
}

#[derive(Deserialize)]
struct HostMint {
    hash: String,
}

/// `POST /api/host/mint`: the server mints a level it holds, with its own key, so the host
/// needs no wallet in the browser. The minter is the level's creator on chain.
async fn host_mint(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    peer: Peer,
    body: Bytes,
) -> Result<Json<serde_json::Value>, ApiError> {
    host_only(&state, &headers, &peer)?;
    let request: HostMint =
        serde_json::from_slice(&body).map_err(|_| bad("bad_request", "send the level's hash"))?;
    let hash = checked_hash(&request.hash)?;
    let (Some(minter), Some(chain)) = (&state.minter, &state.config.chain) else {
        return Err(ApiError(
            StatusCode::SERVICE_UNAVAILABLE,
            "host_mint_off",
            "the server has no key to mint with: set CREATOR_PRIVATE_KEY or DEPLOYER_PRIVATE_KEY, or mint from a wallet".into(),
        ));
    };
    if state.config.mint_blocker().is_some() {
        return Err(temporary_address(&state));
    }
    // Only a level this server holds whole: its token URI must lead somewhere.
    let stored = state.store.meta(hash).await.map_err(internal)?;
    if stored.is_none_or(|meta| meta.audio_type.is_none()) {
        return Err(ApiError(
            StatusCode::NOT_FOUND,
            "unknown_level",
            "upload the level's beatmap and song first".into(),
        ));
    }
    let mut minted = state.minted.lock().await;
    let reply = |level_id: u64, tx: Option<&str>| {
        Json(json!({ "levelId": level_id, "txHash": tx, "creator": minter.address() }))
    };
    if let Some(level_id) = minted.get(hash) {
        return Ok(reply(*level_id, None));
    }
    let call = RelayCall::MintLevel {
        token_uri: format!(
            "{}/api/levels/{hash}/metadata.json",
            state.config.public_base_url
        ),
        beatmap_hash: hash.parse().map_err(|_| bad("bad_hash", "not a hash"))?,
    };
    let receipt = minter.send(call).await.map_err(relay_error)?;
    let level_id = receipt
        .level_id(chain.levels)
        .ok_or_else(|| internal("the mint was mined but reported no level id"))?;
    minted.insert(hash.to_string(), level_id);
    mirror_to_solana(&state, &receipt.tx_hash, &receipt.logs);
    Ok(reply(level_id, Some(&receipt.tx_hash)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostCloseRound {
    level_id: u64,
}

/// `POST /api/host/close-round`: the server ends the round of a level it owns (one minted
/// from the host screen) with the key it mints with, so the room meets the boss's next form
/// without a wallet in the browser. The round's top score wins its prize as always; the
/// server's wallet pays the gas. A level someone else owns is refused by the vault.
async fn host_close_round(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    peer: Peer,
    body: Bytes,
) -> Result<Json<serde_json::Value>, ApiError> {
    host_only(&state, &headers, &peer)?;
    let request: HostCloseRound =
        serde_json::from_slice(&body).map_err(|_| bad("bad_request", "send the level's id"))?;
    let Some(minter) = &state.minter else {
        return Err(ApiError(
            StatusCode::SERVICE_UNAVAILABLE,
            "host_close_off",
            "the server has no key to close rounds with: set CREATOR_PRIVATE_KEY or DEPLOYER_PRIVATE_KEY, or close the round from the level page with the owner's wallet".into(),
        ));
    };
    let level_id = request.level_id;
    let receipt = minter
        .send(RelayCall::CloseRound { level_id })
        .await
        .map_err(relay_error)?;
    mirror_to_solana(&state, &receipt.tx_hash, &receipt.logs);
    // The screens watching the raid look at the chain again now, not at their next turn.
    let round = match &state.chain {
        Some(chain) => chain
            .level(level_id)
            .await
            .ok()
            .flatten()
            .map(|level| level.round),
        None => None,
    };
    if let (Ok((_, scope)), Some(round)) = (raid_scope(&state), round) {
        state.raids.nudge(&raid::RaidKey {
            scope,
            level_id,
            round,
        });
    }
    Ok(Json(
        json!({ "levelId": level_id, "round": round, "txHash": receipt.tx_hash }),
    ))
}

/// Hands the mints and closed rounds of a mined KUB transaction to the Solana mirror, if it
/// is on. Returns at once: the memos are sent from tasks of their own, and nothing that goes
/// wrong there reaches the caller.
fn mirror_to_solana(state: &Arc<AppState>, tx_hash: &str, logs: &[serde_json::Value]) {
    let (Some(mirror), Some(chain)) = (&state.solana, &state.config.chain) else {
        return;
    };
    for event in solana::events_in(logs, tx_hash, chain) {
        // A closed round's log does not carry the level's beatmap hash: it is read from KUB.
        let (state, level_id) = (state.clone(), event.level_id);
        mirror.enqueue(event, async move {
            let level = state.chain.as_ref()?.level(level_id).await.ok()??;
            Some(format!("{:#x}", level.beatmap_hash))
        });
    }
}

fn solana_off() -> ApiError {
    ApiError(
        StatusCode::NOT_FOUND,
        "solana_off",
        "the Solana mirror is off on this server (SOLANA_MIRROR=1 turns it on)".into(),
    )
}

/// `GET /api/solana/level/{level}`: the memos written for a level, and how far each got.
async fn solana_level(
    State(state): State<Arc<AppState>>,
    Path(level): Path<u64>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let (Some(mirror), Some(chain)) = (&state.solana, &state.config.chain) else {
        return Err(solana_off());
    };
    Ok(Json(
        json!({ "mirrors": mirror.of_level(chain.chain_id, level) }),
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SolanaMirrorRequest {
    tx_hash: String,
}

/// `POST /api/solana/mirror`: a browser that minted a level or closed a round with its own
/// wallet names the KUB transaction, so that it is mirrored like the server's own. Nothing
/// is taken on trust: the receipt is read from KUB, and only a mined transaction's events
/// from this deployment's contracts are mirrored, each once.
async fn solana_mirror(
    State(state): State<Arc<AppState>>,
    body: Bytes,
) -> Result<Json<serde_json::Value>, ApiError> {
    let (Some(mirror), Some(chain)) = (&state.solana, &state.config.chain) else {
        return Err(solana_off());
    };
    let request: SolanaMirrorRequest = serde_json::from_slice(&body)
        .map_err(|_| bad("bad_request", "send the transaction's hash as txHash"))?;
    let tx_hash = request.tx_hash.trim().to_lowercase();
    if !is_hash(&tx_hash) {
        return Err(bad(
            "bad_hash",
            "txHash must be 0x followed by 64 hex digits",
        ));
    }
    let known = mirror.of_tx(chain.chain_id, &tx_hash);
    if !known.is_empty() {
        return Ok(Json(json!({ "mirrors": known })));
    }
    let receipt = chain::rpc(
        &reqwest::Client::new(),
        &chain.rpc_url,
        "eth_getTransactionReceipt",
        json!([tx_hash]),
    )
    .await
    .ok()
    .filter(|receipt| receipt["status"].as_str() == Some("0x1"))
    .ok_or_else(|| {
        ApiError(
            StatusCode::NOT_FOUND,
            "unknown_transaction",
            "no successful transaction with this hash on the chain".into(),
        )
    })?;
    let logs = receipt["logs"].as_array().cloned().unwrap_or_default();
    mirror_to_solana(&state, &tx_hash, &logs);
    Ok(Json(
        json!({ "mirrors": mirror.of_tx(chain.chain_id, &tx_hash) }),
    ))
}

/// What the browser needs to talk to the chain. Nothing here is secret.
async fn public_config(State(state): State<Arc<AppState>>) -> Json<serde_json::Value> {
    let chain = state.config.chain.as_ref().map(|chain| {
        json!({
            "chainId": chain.chain_id,
            "rpcUrl": chain.public_rpc_url,
            "explorerUrl": chain.explorer_url,
            "txType": chain.tx_type,
            // True on mainnet: the server pays each guest's play fee with its own USDT.
            "sponsoredPlay": chain.sponsored,
            "sponsoredPlaysPerGuest": state.config.sponsored_plays_per_guest,
            "usdt": chain.usdt,
            "levels": chain.levels,
            "vault": chain.vault,
            "scoreSigner": state.signer.as_ref().map(ScoreSigner::address),
            "relayer": state.relayer.as_ref().map(Relayer::address),
            // The wallet that mints, and so owns, levels made from the host screen.
            "hostMinter": state.minter.as_ref().map(Relayer::address),
        })
    });
    let ai = if state.config.mock_ai {
        Some("mock")
    } else {
        state.providers.as_ref().map(|_| "live")
    };
    Json(json!({
        "publicBaseUrl": state.config.public_base_url,
        "mintBlocked": state.config.mint_blocker(),
        // True when a passcode is set: the host screen can be opened (with it).
        "host": state.host.is_on(),
        "chain": chain,
        "ai": ai,
        "bossMode": state.config.boss_mode,
        // The wallet that writes the memos on Solana devnet; null while the mirror is off.
        "solana": state.solana.as_ref().map(|mirror| json!({
            "cluster": "devnet",
            "explorerUrl": solana::EXPLORER_URL,
            "address": mirror.address(),
        })),
        // False when only the host screen makes levels today (PUBLIC_CREATE=0).
        "publicCreate": state.config.public_create,
    }))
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
    /// The prompt the song was made from; shown to players, never trusted for anything else.
    #[serde(default)]
    prompt: Option<String>,
    beatmap: Beatmap,
}

fn temporary_address(state: &AppState) -> ApiError {
    ApiError(
        StatusCode::CONFLICT,
        "temporary_public_url",
        format!(
            "PUBLIC_BASE_URL ({}) is a temporary address; a level minted now would point at it for good. Use a permanent address, or set ALLOW_TEMPORARY_TOKEN_URI=1 for a throwaway test mint",
            state.config.public_base_url
        ),
    )
}

/// True for a request with the host's passcode. One without the header is a player's; one
/// with a wrong passcode is refused, and counted, as on the host's own routes.
fn from_host(state: &AppState, headers: &HeaderMap, peer: &Peer) -> Result<bool, ApiError> {
    if !headers.contains_key("x-host-passcode") {
        return Ok(false);
    }
    host_only(state, headers, peer).map(|()| true)
}

fn levels_full() -> ApiError {
    ApiError(
        StatusCode::INSUFFICIENT_STORAGE,
        "levels_full",
        "the server holds as many levels as it may; only the host screen adds more now".into(),
    )
}

/// `PUT /api/levels/{hash}/beatmap`: stores a level under the hash of its beatmap. Open to
/// players, within `level_limits`. A level that is stored already is never changed.
async fn put_beatmap(
    State(state): State<Arc<AppState>>,
    Path(hash): Path<String>,
    headers: HeaderMap,
    peer: Peer,
    Json(upload): Json<LevelUpload>,
) -> Result<Response, ApiError> {
    let hash = checked_hash(&hash)?;
    if state.config.mint_blocker().is_some() {
        return Err(temporary_address(&state));
    }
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
        .collect();
    let title = ai::first_letters(&title, MAX_TITLE_CHARS);
    if title.is_empty() {
        return Err(bad("bad_title", "the level needs a title"));
    }
    // Kept as typed, minus control characters; a prompt that is too long is cut, not refused.
    let prompt: Option<String> = upload
        .prompt
        .map(|p| {
            p.trim()
                .chars()
                .filter(|c| !c.is_control())
                .take(ai::MAX_PROMPT_CHARS)
                .collect::<String>()
        })
        .filter(|p| !p.is_empty());
    // A level made from a prompt carries the title a language model wrote, sent back by
    // the browser. It is checked once more here, where it is about to be stored for the
    // NFT's metadata. (A level from the player's own file is named by the player.)
    let title = match &prompt {
        Some(prompt) => ai::safe_title(&title, prompt),
        None => title,
    };
    let stored = Json(
        json!({ "tokenUri": format!("{}/api/levels/{hash}/metadata.json", state.config.public_base_url) }),
    )
    .into_response();
    // Sent again (a retry, a second click): the level stays exactly as it was first stored.
    if state.store.meta(hash).await.map_err(internal)?.is_some() {
        return Ok(stored);
    }
    // A new level names its song, so the song cannot be swapped for another file.
    if upload.beatmap.audio_hash.is_none() {
        return Err(bad(
            "no_audio_hash",
            "the beatmap does not name its song (audioHash): this page is out of date, reload it",
        ));
    }
    if !from_host(&state, &headers, &peer)? {
        let used = state.store.levels_bytes().await.map_err(internal)?;
        if used >= state.level_limits.max_bytes() {
            eprintln!("level limit: levels take {used} bytes; new levels from players are refused");
            return Err(levels_full());
        }
        let ip = client_ip(&headers, peer.0);
        if let Err(seconds) = state.level_limits.admit(ip, std::time::Instant::now()) {
            let per_hour = state.level_limits.per_hour();
            eprintln!(
                "level limit: {ip} added {per_hour} levels in the last hour; refused for {seconds} s"
            );
            return Ok(wait_first(
                "level_limit",
                seconds,
                format!(
                    "this address has added {per_hour} new levels in the last hour; try again in {seconds} seconds"
                ),
            ));
        }
    }
    // The boss made with the level's song, found by the prompt; a level whose song has none
    // (an uploaded file, a song made before boss mode) gets the built-in boss for its music.
    let boss = if state.config.boss_mode {
        let song = prompt
            .as_deref()
            .and_then(ai::clean_prompt)
            .map(|prompt| ai::song_id(&prompt));
        let made = match &song {
            Some(id) => state.store.song_boss(id).await.ok().flatten(),
            None => None,
        };
        Some(match made {
            Some(boss) => (boss, song),
            None => (
                boss::fallback(prompt.as_deref().unwrap_or_default(), &title),
                None,
            ),
        })
    } else {
        None
    };
    state
        .store
        .save_level(
            hash,
            &title,
            prompt.as_deref(),
            &upload.beatmap,
            boss.as_ref().map(|(boss, song)| (boss, song.as_deref())),
        )
        .await
        .map_err(internal)?;
    Ok(stored)
}

/// `PUT /api/levels/{hash}/audio`: the level's song, stored once. A level whose beatmap names
/// its song (`audioHash`) takes that file and no other.
async fn put_audio(
    State(state): State<Arc<AppState>>,
    Path(hash): Path<String>,
    headers: HeaderMap,
    peer: Peer,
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
    let unknown = || {
        ApiError(
            StatusCode::NOT_FOUND,
            "unknown_level",
            "upload the beatmap before the audio".into(),
        )
    };
    let (Some(meta), Some(beatmap)) = (
        state.store.meta(hash).await.map_err(internal)?,
        state.store.beatmap(hash).await.map_err(internal)?,
    ) else {
        return Err(unknown());
    };
    if let Some(named) = beatmap.audio_hash
        && named != beatmint_engine::AudioHash::of(&body)
    {
        return Err(bad(
            "audio_mismatch",
            "this is not the song the level was made with: its keccak256 is not the beatmap's audioHash",
        ));
    }
    // Only a song not stored yet takes room. (Checked before the write, so a few uploads at
    // the same moment may each fit and together go a little past the limit.)
    if meta.audio_type.is_none() && !from_host(&state, &headers, &peer)? {
        let used = state.store.levels_bytes().await.map_err(internal)?;
        if used.saturating_add(body.len() as u64) > state.level_limits.max_bytes() {
            eprintln!(
                "level limit: levels take {used} bytes; a {} byte song is refused",
                body.len()
            );
            return Err(levels_full());
        }
    }
    match state
        .store
        .save_audio(hash, kind, &body)
        .await
        .map_err(internal)?
    {
        AudioSaved::Saved => {
            make_opus_copy(&state, hash).await;
            Ok(StatusCode::NO_CONTENT)
        }
        AudioSaved::Again => Ok(StatusCode::NO_CONTENT),
        AudioSaved::Taken => Err(ApiError(
            StatusCode::CONFLICT,
            "audio_taken",
            "the level already has a different song, and it stays".into(),
        )),
        AudioSaved::UnknownLevel => Err(unknown()),
    }
}

/// Makes the smaller Opus copy of a level's song if there is none yet. Failing is not an
/// error for the upload: players then download the original.
async fn make_opus_copy(state: &AppState, hash: &str) {
    let kbps = state.config.audio_opus_kbps;
    let (original, copy) = state.store.audio_paths(hash);
    if kbps == 0 || copy.exists() {
        return;
    }
    match transcode::to_opus(&state.config.ffmpeg, &original, &copy, kbps).await {
        Ok(_) => {}
        Err(reason) => eprintln!("no Opus copy for level {hash}: {reason}"),
    }
}

#[derive(Deserialize)]
struct AudioQuery {
    /// `opus` asks for the smaller copy; the original is sent when there is none.
    format: Option<String>,
}

/// The static `/audio` route shadows `/{file}`, so its GET is wired here.
async fn get_audio(
    state: State<Arc<AppState>>,
    Path(hash): Path<String>,
    Query(query): Query<AudioQuery>,
) -> Result<Response, ApiError> {
    if query.format.as_deref() == Some("opus") {
        return smaller_audio(state, &hash).await;
    }
    get_level_file(state, Path((hash, "audio".to_string()))).await
}

/// The smaller Opus copy of a level's song; the original when there is none (yet).
async fn smaller_audio(state: State<Arc<AppState>>, hash: &str) -> Result<Response, ApiError> {
    if is_hash(hash)
        && let Some(bytes) = state.store.opus_audio(hash).await.map_err(internal)?
    {
        return Ok((
            [
                (header::CONTENT_TYPE, "audio/webm"),
                (header::CACHE_CONTROL, LEVEL_AUDIO_CACHE),
            ],
            bytes,
        )
            .into_response());
    }
    let mut response = Box::pin(get_level_file(
        state,
        Path((hash.to_string(), "audio".to_string())),
    ))
    .await?;
    // The original standing in for a smaller copy that is not there (yet): not to be kept
    // for long under the smaller copy's address.
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        header::HeaderValue::from_static("public, max-age=60"),
    );
    Ok(response)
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
                "description": match &meta.prompt {
                    Some(prompt) => format!("A BeatMint rhythm level made from the prompt: {prompt}"),
                    None => "A BeatMint rhythm level.".to_string(),
                },
                "prompt": meta.prompt,
                // A level minted before boss mode has no boss of its own: it gets the
                // built-in one for its music, without a voice; one made before Boss Rush
                // gets the built-in later forms.
                "boss": match meta.boss.is_some() || state.config.boss_mode {
                    true => state.store.level_boss(hash).await.map_err(internal)?,
                    false => None,
                },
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
        // The same two files under names that end like files. A CDN in front of the server
        // (Cloudflare) decides what to keep by the end of the address, not by these headers
        // alone: measured on 7 Dec 2026, `/audio` was passed through every time.
        "audio.webm" => smaller_audio(State(state), hash).await,
        "audio" | "audio.bin" => {
            let (kind, bytes) = state
                .store
                .audio(hash)
                .await
                .map_err(internal)?
                .ok_or_else(missing)?;
            Ok((
                [
                    (header::CONTENT_TYPE, kind),
                    (header::CACHE_CONTROL, LEVEL_AUDIO_CACHE.into()),
                ],
                bytes,
            )
                .into_response())
        }
        voice if boss::parse_voice_file(voice).is_some() => {
            let (form, line) = boss::parse_voice_file(voice).expect("checked above");
            let bytes = state
                .store
                .level_boss_voice(hash, form, line)
                .await
                .map_err(internal)?
                .ok_or_else(missing)?;
            Ok((
                [
                    (header::CONTENT_TYPE, "audio/mpeg"),
                    (header::CACHE_CONTROL, LEVEL_AUDIO_CACHE),
                ],
                bytes,
            )
                .into_response())
        }
        _ => Err(missing()),
    }
}

/// The boss of a song: the stored one, or made now and stored. Claude writes it and
/// ElevenLabs voices its four lines, once; without them it is the built-in boss for the
/// kind of music, with no voice. Never fails: a level always has a boss.
///
/// Boss Rush: the boss comes with its later forms. Only the first form's voice is waited
/// for, so the level can be played as soon as it is ready; the later forms are voiced
/// afterwards, behind everything else at the ElevenLabs gate (see `voice_later_forms`).
///
/// `written` is what the language model said about the boss when it was asked for the plan
/// in the same request; `None` asks it now (a song made before it had a boss).
async fn boss_for_song(
    state: &Arc<AppState>,
    plan: &ai::SongPlan,
    prompt: &str,
    written: Option<Result<boss::Boss, String>>,
    priority: gate::Priority,
) -> boss::Boss {
    if let Ok(Some(boss)) = state.store.song_boss(&plan.id).await {
        return boss;
    }
    let live = (!state.config.mock_ai)
        .then_some(state.providers.as_ref())
        .flatten();
    let written = match (written, live.filter(|providers| providers.can_plan())) {
        (Some(written), _) => written,
        (None, Some(providers)) => providers.boss(prompt, &plan.title).await,
        (None, None) => Err("no language model".to_string()),
    };
    let mut boss = written
        .unwrap_or_else(|e| {
            if live.is_some() {
                eprintln!("FALLBACK: built-in boss: {e}");
            }
            boss::fallback(prompt, &plan.title)
        })
        .with_forms();
    let speaker = live.filter(|providers| providers.can_speak());
    if let Some(providers) = speaker {
        let speak = |line: boss::Line| {
            let text = boss.line(line).to_string();
            async move {
                let spoken =
                    tokio::time::timeout(BOSS_VOICE_WAIT, providers.speak(&text, priority)).await;
                (
                    line,
                    spoken.unwrap_or_else(|_| Err("ElevenLabs speech: no voice in time".into())),
                )
            }
        };
        let [opening, half, victory, defeat] = boss::Line::ALL;
        let spoken = tokio::join!(speak(opening), speak(half), speak(victory), speak(defeat));
        let mut voiced = Vec::new();
        for (line, audio) in [spoken.0, spoken.1, spoken.2, spoken.3] {
            let saved = match audio {
                Ok(audio) => state
                    .store
                    .save_song_boss_voice(&plan.id, 1, line, &audio)
                    .await
                    .map_err(|e| e.to_string()),
                Err(e) => Err(e),
            };
            match saved {
                Ok(()) => voiced.push(line),
                Err(e) => eprintln!("the boss's {} line has no voice: {e}", line.slug()),
            }
        }
        boss.voiced = voiced;
    }
    if let Err(e) = state.store.save_song_boss(&plan.id, &boss).await {
        eprintln!("the boss could not be stored: {e}");
    }
    if speaker.is_some() {
        tokio::spawn(voice_later_forms(state.clone(), plan.id.clone()));
    }
    boss
}

/// A later form's voice that is not back by now is left out; its lines are still shown.
const LATER_VOICE_WAIT: Duration = Duration::from_secs(600);

/// Voices the lines of the song's boss's later forms that the rush uses (BOSS_TIERS), at the
/// lowest priority, and writes the boss again with them. Nobody hears these lines before the
/// level's first round is over, so they never hold up a song or the first form's voice.
async fn voice_later_forms(state: Arc<AppState>, song: String) {
    let Ok(Some(boss)) = state.store.song_boss(&song).await else {
        return;
    };
    let mut jobs = tokio::task::JoinSet::new();
    for form in boss::forms_in_rush(state.raids.tiers()) {
        if form == 1 {
            continue;
        }
        for line in boss::Line::ALL {
            if boss.form(form).voiced.contains(&line) {
                continue;
            }
            let text = boss.form(form).line(line).to_string();
            let state = state.clone();
            jobs.spawn(async move {
                let Some(providers) = state.providers.as_ref() else {
                    return (form, line, Err("no ElevenLabs".to_string()));
                };
                let spoken = tokio::time::timeout(
                    LATER_VOICE_WAIT,
                    providers.speak(&text, gate::Priority::Later),
                )
                .await;
                (
                    form,
                    line,
                    spoken.unwrap_or_else(|_| Err("ElevenLabs speech: no voice in time".into())),
                )
            });
        }
    }
    let mut voiced = Vec::new();
    while let Some(done) = jobs.join_next().await {
        let Ok((form, line, audio)) = done else {
            continue;
        };
        let saved = match audio {
            Ok(audio) => state
                .store
                .save_song_boss_voice(&song, form, line, &audio)
                .await
                .map_err(|e| e.to_string()),
            Err(e) => Err(e),
        };
        match saved {
            Ok(()) => voiced.push((form, line)),
            Err(e) => eprintln!(
                "form {form} of the boss: the {} line has no voice: {e}",
                line.slug()
            ),
        }
    }
    if voiced.is_empty() {
        return;
    }
    // Read again: the boss on disk is the one to add to.
    let Ok(Some(mut boss)) = state.store.song_boss(&song).await else {
        return;
    };
    for (form, line) in voiced {
        if let Some(each) = boss.form_mut(form).filter(|_| form > 1)
            && !each.voiced.contains(&line)
        {
            each.voiced.push(line);
        }
    }
    if let Err(e) = state.store.save_song_boss(&song, &boss).await {
        eprintln!("the boss's later voices could not be stored: {e}");
    }
}

async fn get_song_boss_voice(
    State(state): State<Arc<AppState>>,
    Path((id, file)): Path<(String, String)>,
) -> Result<Response, ApiError> {
    let unknown = || {
        ApiError(
            StatusCode::NOT_FOUND,
            "unknown_song",
            "no such song file".into(),
        )
    };
    if !ai::is_song_id(&id) {
        return Err(bad("bad_song_id", "not a song id"));
    }
    let (form, line) = boss::parse_voice_file(&file).ok_or_else(unknown)?;
    let bytes = state
        .store
        .song_boss_voice(&id, form, line)
        .await
        .map_err(internal)?
        .ok_or_else(unknown)?;
    Ok(([(header::CONTENT_TYPE, "audio/mpeg")], bytes).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScoreRequest {
    pub play_id: u64,
    pub level_id: u64,
    pub player: Address,
    pub input_log: Vec<InputEvent>,
    /// The player's EIP-712 signature over (play, level, hash of the log); see `signer::claim_digest`.
    #[serde(default)]
    pub player_signature: String,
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

    // Only the wallet that paid may have this play scored: the first log scored is final,
    // so anyone else asking could otherwise spend the play on a bad run.
    let log_hash = signer::log_hash(&request.input_log);
    let claim = signer::claim_digest(
        request.play_id,
        request.level_id,
        log_hash,
        chain_config.chain_id,
        chain_config.vault,
    );
    if signer::recover(&request.player_signature, &claim) != Some(request.player) {
        return Err(refuse(
            StatusCode::FORBIDDEN,
            "bad_player_signature",
            "the score request is not signed by the player's wallet",
        ));
    }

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
    let log_hash = format!("{log_hash:#x}");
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

    // The raid's damage comes from this replay and nothing else, once per paid play.
    if state.config.boss_mode {
        let key = raid::RaidKey {
            scope: scope.clone(),
            level_id: play.level_id,
            round: play.round,
        };
        state.raids.credit(
            &key,
            u64::from(beatmint_engine::boss::solo_hp(&beatmap)),
            &format!("{:#x}", request.player),
            request.play_id,
            u64::from(beatmint_engine::boss::damage(&replay.summary)),
        );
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

/// The fight going on at a level right now, and what describing it needs.
struct RaidNow {
    key: raid::RaidKey,
    solo_hp: u64,
    hash: String,
}

fn raid_off() -> ApiError {
    ApiError(
        StatusCode::NOT_FOUND,
        "boss_mode_off",
        "this server runs without boss mode (BOSS_MODE=1)".into(),
    )
}

fn raid_scope(state: &AppState) -> Result<(&Chain, String), ApiError> {
    if !state.config.boss_mode {
        return Err(raid_off());
    }
    match (&state.chain, &state.config.chain) {
        (Some(chain), Some(config)) => {
            Ok((chain, format!("{}-{:#x}", config.chain_id, config.vault)))
        }
        _ => Err(ApiError(
            StatusCode::SERVICE_UNAVAILABLE,
            "chain_not_configured",
            "a raid needs the contracts: this server has none configured".into(),
        )),
    }
}

async fn raid_of(state: &AppState, level_id: u64, round: Option<u64>) -> Result<RaidNow, ApiError> {
    let (chain, scope) = raid_scope(state)?;
    let unknown = || {
        ApiError(
            StatusCode::NOT_FOUND,
            "unknown_level",
            "no such level on this server".into(),
        )
    };
    let level = chain
        .level_for_raid(level_id)
        .await
        .map_err(chain_error)?
        .ok_or_else(unknown)?;
    let hash = format!("{:#x}", level.beatmap_hash);
    let beatmap = state
        .store
        .beatmap(&hash)
        .await
        .map_err(internal)?
        .ok_or_else(unknown)?;
    Ok(RaidNow {
        key: raid::RaidKey {
            scope,
            level_id,
            round: round.unwrap_or(level.round),
        },
        solo_hp: u64::from(beatmint_engine::boss::solo_hp(&beatmap)),
        hash,
    })
}

/// The state of the fight as the host screen shows it: the shared hit points, who is in it,
/// and the level's boss.
async fn raid_view(state: &AppState, level_id: u64) -> Result<serde_json::Value, ApiError> {
    let now = raid_of(state, level_id, None).await?;
    let title = match state.store.meta(&now.hash).await.map_err(internal)? {
        Some(meta) => meta.title,
        None => String::new(),
    };
    // All its forms: the screen shows the one this round fights (`form`).
    let boss = state
        .store
        .level_boss(&now.hash)
        .await
        .map_err(internal)?
        .unwrap_or_else(|| boss::fallback("", &title));
    let mut view =
        serde_json::to_value(state.raids.snapshot(&now.key, now.solo_hp)).map_err(internal)?;
    view["hash"] = json!(now.hash);
    view["title"] = json!(title);
    view["boss"] = json!(boss);
    Ok(view)
}

async fn get_raid(
    State(state): State<Arc<AppState>>,
    Path(level_id): Path<u64>,
) -> Result<Response, ApiError> {
    let view = raid_view(&state, level_id).await?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(view)).into_response())
}

/// How often a stream looks at the chain on its own, to notice a round that was closed.
const RAID_ROUND_CHECK: Duration = Duration::from_secs(4);

/// The same state as a stream: one `raid` event now and one after every change. A screen
/// that cannot keep a stream open asks `GET /api/raid/{level}` once a second instead.
async fn raid_events(
    State(state): State<Arc<AppState>>,
    Path(level_id): Path<u64>,
) -> Result<Response, ApiError> {
    let first = raid_view(&state, level_id).await?;
    let mut changes = state.raids.subscribe();
    let (events, stream) = tokio::sync::mpsc::channel(8);
    tokio::spawn(async move {
        let mut last = first.clone();
        if events.send(song_event("raid", first)).await.is_err() {
            return;
        }
        loop {
            // Wait for a change to this level's fight, or for the next look at the chain.
            let wake = tokio::time::sleep(RAID_ROUND_CHECK);
            tokio::pin!(wake);
            loop {
                tokio::select! {
                    change = changes.recv() => match change {
                        Ok(key) if key.level_id == level_id => break,
                        Ok(_) => {}
                        // Fell behind or the sender is gone: look for ourselves.
                        Err(_) => break,
                    },
                    () = &mut wake => break,
                    () = events.closed() => return,
                }
            }
            match raid_view(&state, level_id).await {
                Ok(view) if view != last => {
                    last = view.clone();
                    if events.send(song_event("raid", view)).await.is_err() {
                        return;
                    }
                }
                Ok(_) => {}
                // The level is not on this deployment (a browser kept the address of a
                // level of another one): the stream ends, and asks the chain nothing more.
                Err(ApiError(_, "unknown_level", _)) => return,
                Err(ApiError(_, code, message)) => eprintln!("raid stream: {code}: {message}"),
            }
        }
    });
    let mut response = Sse::new(ReceiverStream::new(stream))
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(15)))
        .into_response();
    // Proxies must pass each event on as it comes, not collect them.
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        "no-store, no-transform".parse().expect("static"),
    );
    response
        .headers_mut()
        .insert("x-accel-buffering", "no".parse().expect("static"));
    Ok(response)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RaidJoin {
    play_id: u64,
}

/// A player who has paid for a play is about to fight: they count as in the raid from now,
/// before their run is finished. Only a real paid play of an open round counts.
async fn raid_join(
    State(state): State<Arc<AppState>>,
    Json(request): Json<RaidJoin>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let (chain, _) = raid_scope(&state)?;
    let play = chain.play(request.play_id).await.map_err(chain_error)?;
    if play.player == Address::ZERO {
        return Err(ApiError(
            StatusCode::NOT_FOUND,
            "unknown_play",
            "this play id has not been paid for".into(),
        ));
    }
    if !play.round_open {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "round_over",
            "the round this play belongs to has been closed".into(),
        ));
    }
    let now = raid_of(&state, play.level_id, Some(play.round)).await?;
    state
        .raids
        .join(&now.key, now.solo_hp, &format!("{:#x}", play.player));
    Ok(Json(
        serde_json::to_value(state.raids.snapshot(&now.key, now.solo_hp)).map_err(internal)?,
    ))
}

fn ai_off() -> ApiError {
    ApiError(
        StatusCode::SERVICE_UNAVAILABLE,
        "ai_not_configured",
        "song generation is not set up on this server".into(),
    )
}

#[derive(Deserialize)]
struct SongRequest {
    prompt: String,
    /// The guest wallet of the browser that asks, when it has one. Only ever used to make
    /// the limits stricter: naming someone else's or none gains nothing.
    #[serde(default)]
    player: Option<String>,
}

/// Who wants a song made.
enum Asker {
    /// The host screen, with the passcode: no limits, and first in the ElevenLabs queue.
    Host,
    /// Anyone, from the home screen.
    Player {
        ip: std::net::IpAddr,
        guest: Option<Address>,
    },
}

/// A prompt shorter than this many letters says too little to make a song from.
const MIN_PROMPT_LETTERS: usize = 3;

fn song_event(name: &str, data: serde_json::Value) -> Result<Event, Infallible> {
    Ok(Event::default().event(name).data(data.to_string()))
}

/// 429 with how long to wait, in the body (`retryAfterSeconds`) and as `Retry-After`.
fn wait_first(code: &'static str, seconds: u64, message: String) -> Response {
    (
        StatusCode::TOO_MANY_REQUESTS,
        [(header::RETRY_AFTER, seconds.to_string())],
        Json(json!({ "error": code, "message": message, "retryAfterSeconds": seconds })),
    )
        .into_response()
}

/// `POST /api/songs`: a song for a player, from the home screen. Open to everyone, within
/// the limits of `song_limits`; closed altogether with PUBLIC_CREATE=0.
async fn post_song(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    peer: Peer,
    Json(request): Json<SongRequest>,
) -> Result<Response, ApiError> {
    if !state.config.public_create {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            "public_create_off",
            "levels are made at the host screen today".into(),
        ));
    }
    let asker = Asker::Player {
        ip: client_ip(&headers, peer.0),
        guest: request
            .player
            .as_deref()
            .and_then(|player| player.trim().parse().ok()),
    };
    make_song(state, request.prompt, asker).await
}

/// Makes a song from a prompt. The reply is a stream of events, each sent when that stage
/// really starts: `status` {stage: "planning" | "composing"}, then `done` with the plan and
/// the audio URL, or `failed`. A prompt that was generated before answers with `done` at once.
async fn make_song(
    state: Arc<AppState>,
    prompt: String,
    asker: Asker,
) -> Result<Response, ApiError> {
    if !state.config.mock_ai && state.providers.is_none() {
        return Err(ai_off());
    }
    // Refused here, before anything is counted or queued.
    let prompt = ai::clean_prompt(&prompt)
        .filter(|prompt| ai::letters(prompt) >= MIN_PROMPT_LETTERS)
        .ok_or_else(|| {
            bad(
                "bad_prompt",
                format!(
                    "the prompt must be {MIN_PROMPT_LETTERS} to {} characters",
                    ai::MAX_PROMPT_CHARS
                ),
            )
        })?;
    let priority = match asker {
        Asker::Host => gate::Priority::Host,
        Asker::Player { .. } => gate::Priority::Show,
    };
    let id = ai::song_id(&prompt);
    let stored = match state.store.song_plan(&id).await {
        Ok(stored) => stored,
        Err(e) => {
            eprintln!("song cache unreadable, generating again: {e}");
            None
        }
    };
    // Only a song that has to be made now costs anything: one that exists is not counted.
    let place = match (&stored, &asker) {
        (None, Asker::Player { ip, guest }) => {
            let now = std::time::Instant::now();
            match state.song_limits.admit(*ip, *guest, now) {
                Ok(place) => Some(place),
                Err(song_limits::Refusal::Cooldown(seconds)) => {
                    return Ok(wait_first(
                        "song_cooldown",
                        seconds,
                        format!("you made a song a moment ago; try again in {seconds} seconds"),
                    ));
                }
                Err(song_limits::Refusal::Full(seconds)) => {
                    eprintln!(
                        "song limit: {} songs from players in the last hour; {ip} is refused for {seconds} s",
                        state.song_limits.per_hour()
                    );
                    return Ok(wait_first(
                        "songs_full",
                        seconds,
                        format!(
                            "players have made all of this hour's songs; try again in {seconds} seconds"
                        ),
                    ));
                }
            }
        }
        _ => None,
    };
    let (events, stream) = tokio::sync::mpsc::channel(8);
    tokio::spawn(async move {
        let done = |plan: &ai::SongPlan, boss: Option<boss::Boss>| {
            song_event(
                "done",
                json!({ "plan": plan, "audioUrl": format!("/api/songs/{}/audio", plan.id), "cached": false, "boss": boss }),
            )
        };
        if let Some(mut plan) = stored {
            // A plan stored before titles were checked.
            plan.title = ai::safe_title(&plan.title, &prompt);
            let boss = match state.config.boss_mode {
                true => Some(boss_for_song(&state, &plan, &prompt, None, priority).await),
                false => None,
            };
            let _ = events
                .send(song_event(
                    "done",
                    json!({ "plan": plan, "audioUrl": format!("/api/songs/{id}/audio"), "cached": true, "boss": boss }),
                ))
                .await;
            return;
        }
        // The song was not made: the player may ask again without waiting.
        let give_back = || {
            if let Some(place) = place {
                state.song_limits.forgive(place);
            }
        };
        // A closed channel means the browser went away; stop working for it.
        if events
            .send(song_event("status", json!({ "stage": "planning" })))
            .await
            .is_err()
        {
            give_back();
            return;
        }
        let failed = |stage: &str, error: String| {
            eprintln!("song generation failed while {stage}: {error}");
            song_event("failed", json!({ "message": "the song could not be made" }))
        };
        // MOCK_AI wins when both are configured, so a rehearsal never spends money by accident.
        let live = (!state.config.mock_ai)
            .then_some(state.providers.as_ref())
            .flatten();
        // With boss mode the plan and the boss come from one request to the language model.
        let (mut plan, written_boss) = match live {
            // Without a language model (no credit, an outage, too slow) the level is still
            // made: the built-in rewrite of the prompt goes to the music service instead,
            // and the boss is the built-in one, without asking a model that just failed.
            Some(providers) => {
                let planned = async {
                    match state.config.boss_mode {
                        true => providers
                            .level(&prompt)
                            .await
                            .map(|idea| (idea.plan, Some(idea.boss))),
                        false => providers.plan(&prompt).await.map(|plan| (plan, None)),
                    }
                };
                let planned = tokio::time::timeout(providers.plan_wait(PLAN_WAIT), planned).await;
                match planned.unwrap_or_else(|_| Err("no plan in time".into())) {
                    Ok(planned) => planned,
                    Err(e) => {
                        eprintln!("FALLBACK: built-in rewrite of the prompt: {e}");
                        providers.note_built_in_brief();
                        let nobody = Err("no language model answered".to_string());
                        (ai::fallback_plan(&prompt), Some(nobody))
                    }
                }
            }
            None => {
                tokio::time::sleep(Duration::from_millis(state.config.mock_ai_delay_ms)).await;
                (ai::mock_plan(&prompt), None)
            }
        };
        let composing = json!({ "stage": "composing", "title": plan.title, "bpm": plan.bpm, "musicPrompt": plan.music_prompt, "fallback": plan.fallback });
        if events.send(song_event("status", composing)).await.is_err() {
            give_back();
            return;
        }
        // The boss is written and voiced while the song is composed, which takes longer.
        let boss = state.config.boss_mode.then(|| {
            let (state, plan, prompt) = (state.clone(), plan.clone(), prompt.clone());
            tokio::spawn(async move {
                boss_for_song(&state, &plan, &prompt, written_boss, priority).await
            })
        });
        let song = match live {
            Some(providers) => providers.compose_for_as(&mut plan, &prompt, priority).await,
            None => {
                tokio::time::sleep(Duration::from_millis(state.config.mock_ai_compose_delay_ms))
                    .await;
                let for_song = plan.clone();
                tokio::task::spawn_blocking(move || ai::mock_song(&for_song))
                    .await
                    .map_err(|e| e.to_string())
            }
        };
        let saved = match song {
            Ok(audio) => state
                .store
                .save_song(&plan, &audio)
                .await
                .map_err(|e| e.to_string()),
            Err(e) => Err(e),
        };
        let boss = match boss {
            Some(making) => making.await.ok(),
            None => None,
        };
        let last = match saved {
            Ok(()) => done(&plan, boss),
            Err(e) => {
                give_back();
                failed("composing", e)
            }
        };
        let _ = events.send(last).await;
    });
    // A comment line every 15 s keeps proxies from closing the stream while the song is composed.
    Ok(Sse::new(ReceiverStream::new(stream))
        .keep_alive(KeepAlive::new().interval(Duration::from_secs(15)))
        .into_response())
}

async fn get_song_audio(
    State(state): State<Arc<AppState>>,
    Path(id): Path<String>,
) -> Result<Response, ApiError> {
    if !ai::is_song_id(&id) {
        return Err(bad("bad_song_id", "not a song id"));
    }
    match state.store.song_audio(&id).await.map_err(internal)? {
        Some((bytes, media_type)) => {
            Ok(([(header::CONTENT_TYPE, media_type)], bytes).into_response())
        }
        None => Err(ApiError(
            StatusCode::NOT_FOUND,
            "unknown_song",
            "no such song".into(),
        )),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CommentaryRequest {
    #[serde(default)]
    title: String,
    /// The finished run. Left out when `event` says what happened instead.
    summary: Option<Summary>,
    /// "newLeader": someone took first place (asked by the host screen).
    event: Option<String>,
}

/// One line about a finished run or a new leader. The reply never waits for a voice:
/// `audioUrl`, when present, is where the spoken line can be fetched a moment later.
/// With MOCK_AI the line is a built-in one and there is no voice.
async fn post_commentary(
    State(state): State<Arc<AppState>>,
    Json(request): Json<CommentaryRequest>,
) -> Result<Json<serde_json::Value>, ApiError> {
    if !state.config.mock_ai && state.providers.is_none() {
        return Err(ai_off());
    }
    let title: String = request.title.chars().filter(|c| !c.is_control()).collect();
    let title = ai::first_letters(&title, MAX_TITLE_CHARS);
    let moment = match (request.event.as_deref(), &request.summary) {
        (Some("newLeader"), _) => Moment::NewLeader,
        (None, Some(summary)) => Moment::of_run(summary.accuracy_bp, summary.miss),
        _ => {
            return Err(bad(
                "bad_commentary",
                "send a summary, or event \"newLeader\"",
            ));
        }
    };
    let slot = Slot::any(moment);
    let built_in = || match &request.summary {
        Some(s) if moment != Moment::NewLeader => {
            ai::mock_commentary(&title, s.accuracy_bp, s.max_combo, s.miss)
        }
        _ => ai::mock_leader_line(slot.variant).to_string(),
    };
    let live = (!state.config.mock_ai)
        .then_some(state.providers.as_ref())
        .flatten();
    let Some(providers) = live else {
        return Ok(Json(
            json!({ "text": built_in(), "audioUrl": null, "mock": true }),
        ));
    };
    // Claude gets a few seconds; past that, or if it fails, the built-in line is shown. The
    // line is still stored when it arrives, so the next player of this kind gets it at once.
    let writing = {
        let state = state.clone();
        let providers = providers.clone();
        tokio::spawn(async move { state.announcer.line(&state.store, &providers, slot).await })
    };
    let text = match tokio::time::timeout(announcer::LINE_WAIT, writing).await {
        Ok(Ok(Ok(text))) => text,
        Ok(Ok(Err(e))) => {
            eprintln!("commentary line failed: {e}");
            return Ok(Json(
                json!({ "text": built_in(), "audioUrl": null, "mock": false, "fallback": true }),
            ));
        }
        // Still being written: this player reads a built-in line, the next one gets the real one.
        _ => {
            return Ok(Json(
                json!({ "text": built_in(), "audioUrl": null, "mock": false, "fallback": true }),
            ));
        }
    };
    let fallback = text == Announcer::built_in(slot);
    let audio_url = if providers.can_speak() {
        // Claimed before answering, so a request for the audio a moment later knows to wait.
        if state.announcer.claim_voice(&state.store, slot).await {
            let (state, providers, text) = (state.clone(), providers.clone(), text.clone());
            tokio::spawn(async move {
                let voiced = state.announcer.voice(&state.store, &providers, slot, &text);
                if let Err(e) = voiced.await {
                    eprintln!("commentary voice failed: {e}");
                }
            });
        }
        Some(format!("/api/commentary/{}/audio", slot.name()))
    } else {
        None
    };
    Ok(Json(
        json!({ "text": text, "audioUrl": audio_url, "mock": false, "fallback": fallback }),
    ))
}

/// The spoken line. A voice still being made is waited for briefly; the browser gives up on
/// its own after four seconds and shows the text alone.
async fn get_commentary_audio(
    State(state): State<Arc<AppState>>,
    Path(name): Path<String>,
) -> Result<Response, ApiError> {
    let slot = Slot::parse(&name).ok_or_else(|| bad("bad_commentary", "no such line"))?;
    let started = std::time::Instant::now();
    loop {
        if let Some(audio) = state
            .store
            .commentary_audio(&name)
            .await
            .map_err(internal)?
        {
            return Ok((
                [
                    (header::CONTENT_TYPE, "audio/mpeg"),
                    (header::CACHE_CONTROL, "public, max-age=86400"),
                ],
                audio,
            )
                .into_response());
        }
        if !state.announcer.is_voicing(slot) || started.elapsed() > announcer::VOICE_WAIT {
            return Err(ApiError(
                StatusCode::NOT_FOUND,
                "no_voice",
                "this line has no voice yet".into(),
            ));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

// ---------------------------------------------------------------- guests and the relayer

fn relayer(state: &AppState) -> Result<&Relayer, ApiError> {
    state.relayer.as_ref().ok_or_else(|| {
        ApiError(
            StatusCode::SERVICE_UNAVAILABLE,
            "relayer_not_configured",
            "guest play is not set up on this server".into(),
        )
    })
}

fn relay_error(error: RelayError) -> ApiError {
    match error {
        RelayError::WouldFail(reason) => ApiError(StatusCode::CONFLICT, "would_fail", reason),
        RelayError::Limited(seconds) => ApiError(
            StatusCode::TOO_MANY_REQUESTS,
            "slow_down",
            format!("too many transactions; try again in {seconds} seconds"),
        ),
        RelayError::Chain(e) => {
            eprintln!("relayer: {e}");
            ApiError(
                StatusCode::BAD_GATEWAY,
                "chain_unreachable",
                "the chain could not be reached or did not confirm the transaction".into(),
            )
        }
    }
}

fn chain_error(e: String) -> ApiError {
    relay_error(RelayError::Chain(e))
}

/// The relayer's address and gas coin balance, for the host screen.
async fn get_relayer(
    State(state): State<Arc<AppState>>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let relayer = relayer(&state)?;
    let balance = relayer.balance().await.map_err(chain_error)?;
    // On mainnet the relayer also pays the play fees: its USDT and the vault's allowance.
    let usdt = match relayer.sponsored() {
        true => {
            let sponsor = relayer.sponsor().await.map_err(chain_error)?;
            let spendable = sponsor.balance.min(sponsor.allowance);
            // How many more plays the relayer can pay for: the gas for each (playFor and
            // the score) at the chain's price, and the fee for each.
            let price = relayer.gas_price().await.map_err(chain_error)?;
            let per_play =
                price.saturating_mul(alloy_primitives::U256::from(relayer::GAS_PER_PLAY));
            let zero = alloy_primitives::U256::ZERO;
            let by_gas = if per_play == zero {
                zero
            } else {
                balance / per_play
            };
            let by_usdt = if sponsor.fee == zero {
                zero
            } else {
                spendable / sponsor.fee
            };
            json!({
                "playsLeft": by_gas.min(by_usdt).to_string(),
                "playsLeftByGas": by_gas.to_string(),
                "playsLeftByUsdt": by_usdt.to_string(),
                "playsPerGuest": state.config.sponsored_plays_per_guest,
                "balance": sponsor.balance.to_string(),
                "allowance": sponsor.allowance.to_string(),
                "fee": sponsor.fee.to_string(),
                "low": spendable < alloy_primitives::U256::from(relayer::LOW_USDT),
                "approved": sponsor.allowance >= sponsor.fee,
                "appointed": sponsor.vault_relayer == relayer.address(),
            })
        }
        false => serde_json::Value::Null,
    };
    Ok(Json(json!({
        "address": relayer.address(),
        "balanceWei": balance.to_string(),
        "lowBalanceWei": relayer.low_balance_wei.to_string(),
        "low": balance < relayer.low_balance_wei,
        "maxTxPerMinute": relayer.per_player_per_minute,
        "usdt": usdt,
    })))
}

#[derive(Deserialize)]
struct PermitSignature {
    deadline: u64,
    v: u8,
    r: B256,
    s: B256,
}

#[derive(Deserialize)]
struct GuestSetup {
    player: Address,
    /// The guest's signed USDT approval for the vault; needed only while they have none.
    permit: Option<PermitSignature>,
}

/// Gets a guest ready to pay: test USDT from the faucet if they have less than one fee,
/// and their signed approval for the vault if it is not in place yet.
async fn guest_setup(
    State(state): State<Arc<AppState>>,
    Json(request): Json<GuestSetup>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let relayer = relayer(&state)?;
    // Mainnet: the relayer pays the fee itself, so a guest needs neither USDT nor an approval.
    if relayer.sponsored() {
        return Ok(Json(
            json!({ "funded": false, "approved": false, "sponsored": true }),
        ));
    }
    let guest = relayer.guest(request.player).await.map_err(chain_error)?;
    let needs_funds = guest.balance < guest.fee;
    let needs_approval = guest.allowance < guest.fee;
    if needs_funds && !guest.faucet_ready {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "faucet_cooldown",
            "this wallet is out of test USDT and used the faucet less than an hour ago".into(),
        ));
    }
    let permit = match (needs_approval, request.permit) {
        (true, None) => {
            return Err(bad(
                "permit_needed",
                "a signed USDT approval is needed first",
            ));
        }
        (true, Some(permit)) => Some(RelayCall::Permit {
            owner: request.player,
            deadline: permit.deadline,
            v: permit.v,
            r: permit.r,
            s: permit.s,
        }),
        (false, _) => None,
    };
    let count = usize::from(needs_funds) + usize::from(permit.is_some());
    if count > 0 {
        relayer
            .reserve(request.player, count)
            .map_err(relay_error)?;
    }
    // The two do not depend on each other, so they can share a block.
    let fund = async {
        match needs_funds {
            true => relayer
                .send(RelayCall::FaucetTo { to: request.player })
                .await
                .map(Some),
            false => Ok(None),
        }
    };
    let approve = async {
        match permit {
            Some(call) => relayer.send(call).await.map(Some),
            None => Ok(None),
        }
    };
    let (funded, approved) = tokio::try_join!(fund, approve).map_err(relay_error)?;
    Ok(Json(
        json!({ "funded": funded.is_some(), "approved": approved.is_some() }),
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GuestPlay {
    player: Address,
    level_id: u64,
    deadline: u64,
    /// The guest's EIP-712 `Play` signature.
    signature: HexBytes,
}

async fn guest_play(
    State(state): State<Arc<AppState>>,
    Json(request): Json<GuestPlay>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let relayer = relayer(&state)?;
    relayer.reserve(request.player, 1).map_err(relay_error)?;
    let (player, level_id, deadline, signature) = (
        request.player,
        request.level_id,
        request.deadline,
        request.signature,
    );
    if relayer.sponsored() {
        // The budget is real money: each guest wallet gets a few plays and no more.
        let played = relayer.plays_of(player).await.map_err(chain_error)?;
        if played >= alloy_primitives::U256::from(state.config.sponsored_plays_per_guest) {
            return Err(ApiError(
                StatusCode::FORBIDDEN,
                "free_plays_used",
                format!(
                    "this guest has used all {} free plays",
                    state.config.sponsored_plays_per_guest
                ),
            ));
        }
    }
    let call = match relayer.sponsored() {
        // Mainnet: the fee comes from the relayer's USDT, the play is the guest's.
        true => RelayCall::PlayFor {
            player,
            level_id,
            deadline,
            signature,
        },
        false => RelayCall::PayToPlayFor {
            player,
            level_id,
            deadline,
            signature,
        },
    };
    let receipt = relayer.send(call).await.map_err(relay_error)?;
    let vault = state
        .config
        .chain
        .as_ref()
        .map(|chain| chain.vault)
        .unwrap_or_default();
    let play_id = receipt
        .play_id(vault)
        .ok_or_else(|| internal("the pay transaction has no Played event"))?;
    Ok(Json(
        json!({ "playId": play_id, "txHash": receipt.tx_hash }),
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GuestScore {
    play_id: u64,
    score: u64,
    deadline: u64,
    /// The score server's signature, as returned by `POST /api/scores`.
    signature: HexBytes,
}

async fn guest_score(
    State(state): State<Arc<AppState>>,
    Json(request): Json<GuestScore>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let relayer = relayer(&state)?;
    let chain = state
        .chain
        .as_ref()
        .ok_or_else(|| internal("relayer without a chain"))?;
    // The transaction is counted against whoever paid for the play.
    let play = chain.play(request.play_id).await.map_err(chain_error)?;
    if play.player == Address::ZERO {
        return Err(ApiError(
            StatusCode::NOT_FOUND,
            "unknown_play",
            "this play id has not been paid for".into(),
        ));
    }
    relayer.reserve(play.player, 1).map_err(relay_error)?;
    let receipt = relayer
        .send(RelayCall::SubmitScoreFor {
            play_id: request.play_id,
            score: request.score,
            deadline: request.deadline,
            signature: request.signature,
        })
        .await
        .map_err(relay_error)?;
    Ok(Json(json!({ "txHash": receipt.tx_hash })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GuestClaim {
    player: Address,
    level_id: u64,
    round: u64,
}

/// Sends a closed round's prize to its winner, whoever asks.
async fn guest_claim(
    State(state): State<Arc<AppState>>,
    Json(request): Json<GuestClaim>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let relayer = relayer(&state)?;
    relayer.reserve(request.player, 1).map_err(relay_error)?;
    let receipt = relayer
        .send(RelayCall::ClaimPrizeFor {
            level_id: request.level_id,
            round: request.round,
        })
        .await
        .map_err(relay_error)?;
    Ok(Json(json!({ "txHash": receipt.tx_hash })))
}
