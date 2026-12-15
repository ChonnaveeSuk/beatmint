//! Sends transactions for players who have no gas coin.
//!
//! The relayer can only ever make the five calls in [`RelayCall`], each to one of this
//! deployment's own two contracts. There is no way to hand it an address or calldata.
//! Every call is simulated first, so a request that would revert costs no gas.

use crate::chain::{hex, rpc, unhex};
use crate::config::ChainConfig;
use alloy_consensus::{SignableTransaction, TxEnvelope, TxLegacy};
use alloy_eips::eip2718::Encodable2718;
use alloy_primitives::{Address, B256, Bytes, TxKind, U256};
use alloy_signer::SignerSync;
use alloy_signer_local::PrivateKeySigner;
use alloy_sol_types::{SolCall, SolError, SolEvent, sol};
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};

sol! {
    function faucetTo(address to) external;
    function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s) external;
    function payToPlayFor(address player, uint256 levelId, uint256 deadline, bytes signature) external returns (uint256);
    function playFor(address player, uint256 levelId, uint256 deadline, bytes signature) external returns (uint256);
    function relayer() external view returns (address);
    function playNonces(address player) external view returns (uint256);
    function submitScoreFor(uint256 playId, uint256 score, uint256 deadline, bytes signature) external;
    function claimPrizeFor(uint256 levelId, uint256 round) external;
    function mint(string uri, bytes32 beatmapHash) external returns (uint256 levelId);
    function closeRound(uint256 levelId) external;

    function balanceOf(address account) external view returns (uint256);
    function allowance(address owner, address spender) external view returns (uint256);
    function nextFaucetAt(address account) external view returns (uint256);
    function playFee() external view returns (uint256);

    event LevelMinted(uint256 indexed levelId, address indexed creator, bytes32 indexed beatmapHash, string uri);
    event Played(uint256 indexed playId, uint256 indexed levelId, address indexed player, uint256 round, uint256 creatorShare, uint256 poolShare);

    error BadSignature();
    error NotRelayer();
    error SignatureExpired();
    error UnknownLevel(uint256 levelId);
    error UnknownPlay(uint256 playId);
    error ScoreAlreadySubmitted();
    error RoundOver();
    error RoundNotClosed();
    error NotWinner();
    error PrizeAlreadyClaimed();
    error NotLevelOwner();
    error RoundTooYoung(uint256 closableAt);
    error RoundEmpty();
    error FaucetCooldown(uint256 availableAt);
    error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed);
    error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed);
    error ERC2612ExpiredSignature(uint256 deadline);
    error ERC2612InvalidSigner(address signer, address owner);
}

/// Everything the relayer is able to send.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RelayCall {
    FaucetTo {
        to: Address,
    },
    /// Unlimited USDT allowance from `owner` to the vault, and to nothing else.
    Permit {
        owner: Address,
        deadline: u64,
        v: u8,
        r: B256,
        s: B256,
    },
    PayToPlayFor {
        player: Address,
        level_id: u64,
        deadline: u64,
        signature: Bytes,
    },
    /// The same play, but the fee comes from the relayer's own USDT (mainnet: the guest
    /// holds no token). The vault lets only its appointed relayer send this.
    PlayFor {
        player: Address,
        level_id: u64,
        deadline: u64,
        signature: Bytes,
    },
    SubmitScoreFor {
        play_id: u64,
        score: u64,
        deadline: u64,
        signature: Bytes,
    },
    ClaimPrizeFor {
        level_id: u64,
        round: u64,
    },
    /// Mints a level; whoever sends it is the level's creator. Only the host's minter sends
    /// this, never the guests' relayer.
    MintLevel {
        token_uri: String,
        beatmap_hash: B256,
    },
    /// Ends a level's round; only its owner can. The host's minter sends this for the levels
    /// it minted, never the guests' relayer.
    CloseRound {
        level_id: u64,
    },
}

impl RelayCall {
    /// Gas limit to send with, given what a simulation used. Unused gas is not charged, so
    /// the head-room is free; running out reverts the transaction and wastes the fee.
    ///
    /// A score's cost depends on the leaderboard at the moment it is mined, not when it
    /// was simulated: with many players submitting at once the board fills up in between,
    /// and inserting into a full board rewrites up to ten entries.
    pub fn gas_limit(&self, estimate: u64) -> u64 {
        let extra = match self {
            RelayCall::SubmitScoreFor { .. } => 400_000,
            // A mint stores the token URI: its cost grows with the address's length.
            RelayCall::MintLevel { .. } => 120_000,
            // The first play of a round or for a creator writes fresh storage slots.
            RelayCall::PayToPlayFor { .. } | RelayCall::PlayFor { .. } => 80_000,
            _ => 20_000,
        };
        (estimate.saturating_mul(13) / 10).saturating_add(extra)
    }

    /// The contract to call and the calldata. The target is always the deployment's USDT or vault.
    pub fn encode(&self, config: &ChainConfig) -> (Address, Vec<u8>) {
        match self {
            RelayCall::MintLevel {
                token_uri,
                beatmap_hash,
            } => (
                config.levels,
                mintCall {
                    uri: token_uri.clone(),
                    beatmapHash: *beatmap_hash,
                }
                .abi_encode(),
            ),
            RelayCall::FaucetTo { to } => (config.usdt, faucetToCall { to: *to }.abi_encode()),
            RelayCall::Permit {
                owner,
                deadline,
                v,
                r,
                s,
            } => (
                config.usdt,
                permitCall {
                    owner: *owner,
                    spender: config.vault,
                    value: U256::MAX,
                    deadline: U256::from(*deadline),
                    v: *v,
                    r: *r,
                    s: *s,
                }
                .abi_encode(),
            ),
            RelayCall::PayToPlayFor {
                player,
                level_id,
                deadline,
                signature,
            } => (
                config.vault,
                payToPlayForCall {
                    player: *player,
                    levelId: U256::from(*level_id),
                    deadline: U256::from(*deadline),
                    signature: signature.clone(),
                }
                .abi_encode(),
            ),
            RelayCall::PlayFor {
                player,
                level_id,
                deadline,
                signature,
            } => (
                config.vault,
                playForCall {
                    player: *player,
                    levelId: U256::from(*level_id),
                    deadline: U256::from(*deadline),
                    signature: signature.clone(),
                }
                .abi_encode(),
            ),
            RelayCall::SubmitScoreFor {
                play_id,
                score,
                deadline,
                signature,
            } => (
                config.vault,
                submitScoreForCall {
                    playId: U256::from(*play_id),
                    score: U256::from(*score),
                    deadline: U256::from(*deadline),
                    signature: signature.clone(),
                }
                .abi_encode(),
            ),
            RelayCall::ClaimPrizeFor { level_id, round } => (
                config.vault,
                claimPrizeForCall {
                    levelId: U256::from(*level_id),
                    round: U256::from(*round),
                }
                .abi_encode(),
            ),
            RelayCall::CloseRound { level_id } => (
                config.vault,
                closeRoundCall {
                    levelId: U256::from(*level_id),
                }
                .abi_encode(),
            ),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum RelayError {
    /// The call would revert (or did); nothing useful can be sent. Carries the reason.
    WouldFail(String),
    /// Too many transactions; try again after this many seconds.
    Limited(u64),
    Chain(String),
}

/// Sliding one-minute windows: one per player and one for everybody together.
pub struct Limiter {
    per_player: usize,
    total: usize,
    players: HashMap<Address, VecDeque<Instant>>,
    all: VecDeque<Instant>,
}

const WINDOW: Duration = Duration::from_secs(60);

impl Limiter {
    pub fn new(per_player: usize, total: usize) -> Limiter {
        Limiter {
            per_player,
            total,
            players: HashMap::new(),
            all: VecDeque::new(),
        }
    }

    /// Books `count` transactions for `player`, all or nothing. On refusal returns the
    /// seconds until enough room frees up.
    pub fn take(&mut self, player: Address, count: usize, now: Instant) -> Result<(), u64> {
        let fresh = |times: &mut VecDeque<Instant>| {
            while times
                .front()
                .is_some_and(|t| now.duration_since(*t) >= WINDOW)
            {
                times.pop_front();
            }
        };
        fresh(&mut self.all);
        // Forget players whose window has emptied, so the map cannot grow without bound.
        self.players.retain(|_, times| {
            fresh(times);
            !times.is_empty()
        });
        let wait = |times: &VecDeque<Instant>, limit: usize| {
            if times.len() + count <= limit {
                return None;
            }
            // Room appears when enough of the oldest entries have aged out.
            let needed = times.len() + count - limit;
            let seconds = times
                .get(needed - 1)
                .map(|t| (WINDOW - now.duration_since(*t)).as_secs() + 1)
                .unwrap_or(WINDOW.as_secs());
            Some(seconds)
        };
        let mine = self.players.entry(player).or_default();
        if let Some(seconds) = wait(mine, self.per_player).or_else(|| wait(&self.all, self.total)) {
            if mine.is_empty() {
                self.players.remove(&player);
            }
            return Err(seconds);
        }
        for _ in 0..count {
            mine.push_back(now);
            self.all.push_back(now);
        }
        Ok(())
    }
}

pub struct Receipt {
    pub tx_hash: String,
    pub logs: Vec<Value>,
}

impl Receipt {
    /// The level id from the level contract's `LevelMinted` event, if this transaction minted one.
    pub fn level_id(&self, levels: Address) -> Option<u64> {
        let topic0 = format!("{:#x}", LevelMinted::SIGNATURE_HASH);
        self.logs.iter().find_map(|log| {
            let from_levels = log["address"]
                .as_str()?
                .parse::<Address>()
                .is_ok_and(|address| address == levels);
            let topics = log["topics"].as_array()?;
            if !from_levels || topics.first()?.as_str()? != topic0 {
                return None;
            }
            let id = topics.get(1)?.as_str()?.trim_start_matches("0x");
            u64::from_str_radix(id.trim_start_matches('0'), 16)
                .ok()
                .or_else(|| id.chars().all(|c| c == '0').then_some(0))
        })
    }

    /// The play id from the vault's `Played` event, if this transaction paid for a play.
    pub fn play_id(&self, vault: Address) -> Option<u64> {
        let topic0 = format!("{:#x}", Played::SIGNATURE_HASH);
        self.logs.iter().find_map(|log| {
            let from_vault = log["address"]
                .as_str()?
                .parse::<Address>()
                .is_ok_and(|address| address == vault);
            let topics = log["topics"].as_array()?;
            if !from_vault || topics.first()?.as_str()? != topic0 {
                return None;
            }
            u64::from_str_radix(
                topics
                    .get(1)?
                    .as_str()?
                    .trim_start_matches("0x")
                    .trim_start_matches('0'),
                16,
            )
            .ok()
        })
    }
}

/// What the relayer knows about a guest before deciding what to send for them.
pub struct GuestState {
    pub balance: U256,
    pub allowance: U256,
    pub fee: U256,
    pub faucet_ready: bool,
}

/// The relayer's own USDT when it pays the play fees (mainnet).
#[derive(Clone)]
pub struct SponsorState {
    pub balance: U256,
    /// What the vault may still take from the relayer.
    pub allowance: U256,
    pub fee: U256,
    /// The address the vault accepts `playFor` from.
    pub vault_relayer: Address,
}

/// The host screen warns when the relayer's USDT drops below this: 0.01 USDT (6 decimals),
/// ten plays at the mainnet fee of 0.001.
pub const LOW_USDT: u64 = 10_000;

/// Gas one sponsored play costs the relayer, for the host screen's "plays left": playFor
/// (129,000; 218,000 for the first of a round) plus submitScoreFor (about 127,000), as
/// measured on the chain-96 rehearsal, rounded up.
pub const GAS_PER_PLAY: u64 = 300_000;

pub struct Relayer {
    key: PrivateKeySigner,
    http: reqwest::Client,
    config: ChainConfig,
    /// Next nonce to use; None means "ask the chain". Held while a transaction is being sent.
    nonce: tokio::sync::Mutex<Option<u64>>,
    limiter: std::sync::Mutex<Limiter>,
    pub per_player_per_minute: usize,
    pub low_balance_wei: U256,
    receipt_timeout: Duration,
    /// Answers of the chain that the host screen asks for every few seconds, kept for
    /// `KEEP`: a public RPC counts every request, and ran out of them on 15 Dec 2026.
    gas_price_seen: Kept<U256>,
    balance_seen: Kept<U256>,
    sponsor_seen: Kept<SponsorState>,
}

/// How long the gas price and the relayer's own balances are taken as still true.
const KEEP: Duration = Duration::from_secs(30);

/// One answer and when it was given.
struct Kept<T>(std::sync::Mutex<Option<(Instant, T)>>);

impl<T: Clone> Kept<T> {
    fn new() -> Kept<T> {
        Kept(std::sync::Mutex::new(None))
    }

    fn fresh(&self) -> Option<T> {
        let kept = self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        kept.as_ref()
            .filter(|(at, _)| at.elapsed() < KEEP)
            .map(|(_, value)| value.clone())
    }

    fn keep(&self, value: &T) {
        *self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) =
            Some((Instant::now(), value.clone()));
    }

    fn forget(&self) {
        *self
            .0
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
    }
}

fn quantity(value: &Value) -> Result<U256, String> {
    let text = value.as_str().ok_or("RPC result is not a hex number")?;
    U256::from_str_radix(text.trim_start_matches("0x"), 16)
        .map_err(|e| format!("RPC result is not a number: {e}"))
}

/// Turns a failed simulation into something a person can read.
pub fn explain_revert(error: &str) -> String {
    let known: [(&[u8; 4], &str); 18] = [
        (
            &NotRelayer::SELECTOR,
            "the vault does not accept this server's relayer: its owner must call setRelayer",
        ),
        (
            &BadSignature::SELECTOR,
            "the signature is not valid for this request",
        ),
        (&SignatureExpired::SELECTOR, "the signature has expired"),
        (&UnknownLevel::SELECTOR, "this level does not exist"),
        (&UnknownPlay::SELECTOR, "this play does not exist"),
        (
            &ScoreAlreadySubmitted::SELECTOR,
            "a score was already submitted for this play",
        ),
        (
            &RoundOver::SELECTOR,
            "the round this play belongs to has been closed",
        ),
        (&RoundNotClosed::SELECTOR, "the round is still open"),
        (&NotWinner::SELECTOR, "this round has no prize to claim"),
        (
            &PrizeAlreadyClaimed::SELECTOR,
            "the prize was already claimed",
        ),
        (
            &FaucetCooldown::SELECTOR,
            "the faucet was used less than an hour ago",
        ),
        (&ERC20InsufficientBalance::SELECTOR, "not enough USDT"),
        (
            &ERC20InsufficientAllowance::SELECTOR,
            "the vault is not approved to take USDT",
        ),
        (
            &ERC2612ExpiredSignature::SELECTOR,
            "the approval signature has expired",
        ),
        (
            &ERC2612InvalidSigner::SELECTOR,
            "the approval signature is not valid",
        ),
        (
            &NotLevelOwner::SELECTOR,
            "only the level's owner can close its round",
        ),
        (
            &RoundTooYoung::SELECTOR,
            "the round is too young to close: wait until a minute after its first play",
        ),
        (
            &RoundEmpty::SELECTOR,
            "nobody has paid to play in this round yet",
        ),
    ];
    let lower = error.to_lowercase();
    for (selector, text) in known {
        if lower.contains(&format!("0x{}", alloy_primitives::hex::encode(selector))) {
            return text.to_string();
        }
    }
    "the transaction would fail".to_string()
}

impl Relayer {
    /// `key` is a 32-byte hex private key. The error never echoes it.
    pub fn new(
        key: &str,
        config: ChainConfig,
        per_player_per_minute: usize,
        total_per_minute: usize,
        low_balance_wei: U256,
    ) -> Result<Relayer, String> {
        Relayer::named(
            "RELAYER_PRIVATE_KEY",
            key,
            config,
            per_player_per_minute,
            total_per_minute,
            low_balance_wei,
        )
    }

    /// The same for a key read from another variable; `name` is what an error calls it.
    pub fn named(
        name: &str,
        key: &str,
        config: ChainConfig,
        per_player_per_minute: usize,
        total_per_minute: usize,
        low_balance_wei: U256,
    ) -> Result<Relayer, String> {
        let key = key
            .trim()
            .parse::<PrivateKeySigner>()
            .map_err(|_| format!("{name} is not a valid private key"))?;
        Ok(Relayer {
            key,
            http: reqwest::Client::new(),
            config,
            nonce: tokio::sync::Mutex::new(None),
            limiter: std::sync::Mutex::new(Limiter::new(per_player_per_minute, total_per_minute)),
            per_player_per_minute,
            low_balance_wei,
            receipt_timeout: Duration::from_secs(90),
            gas_price_seen: Kept::new(),
            balance_seen: Kept::new(),
            sponsor_seen: Kept::new(),
        })
    }

    pub fn address(&self) -> Address {
        self.key.address()
    }

    async fn rpc(&self, method: &str, params: Value) -> Result<Value, String> {
        rpc(&self.http, &self.config.rpc_url, method, params).await
    }

    async fn view(&self, to: Address, data: Vec<u8>) -> Result<Vec<u8>, String> {
        let raw = self
            .rpc(
                "eth_call",
                json!([{ "to": to, "data": hex(&data) }, "latest"]),
            )
            .await?;
        unhex(&raw)
    }

    /// The relayer's gas coin, as the chain said at most `KEEP` ago.
    pub async fn balance(&self) -> Result<U256, String> {
        if let Some(balance) = self.balance_seen.fresh() {
            return Ok(balance);
        }
        let balance = quantity(
            &self
                .rpc("eth_getBalance", json!([self.address(), "latest"]))
                .await?,
        )?;
        self.balance_seen.keep(&balance);
        Ok(balance)
    }

    pub async fn guest(&self, player: Address) -> Result<GuestState, String> {
        let (usdt, vault) = (self.config.usdt, self.config.vault);
        let (balance, allowance, fee, next, block) = tokio::try_join!(
            self.view(usdt, balanceOfCall { account: player }.abi_encode()),
            self.view(
                usdt,
                allowanceCall {
                    owner: player,
                    spender: vault
                }
                .abi_encode()
            ),
            self.view(vault, playFeeCall {}.abi_encode()),
            self.view(usdt, nextFaucetAtCall { account: player }.abi_encode()),
            self.rpc("eth_getBlockByNumber", json!(["latest", false])),
        )?;
        let word = |bytes: Vec<u8>| {
            U256::try_from_be_slice(&bytes).ok_or("contract returned a bad number")
        };
        Ok(GuestState {
            balance: word(balance)?,
            allowance: word(allowance)?,
            fee: word(fee)?,
            faucet_ready: quantity(&block["timestamp"])? >= word(next)?,
        })
    }

    /// The relayer's USDT balance, what the vault may take of it, and whom the vault accepts.
    pub async fn sponsor(&self) -> Result<SponsorState, String> {
        if let Some(state) = self.sponsor_seen.fresh() {
            return Ok(state);
        }
        let state = self.sponsor_now().await?;
        self.sponsor_seen.keep(&state);
        Ok(state)
    }

    async fn sponsor_now(&self) -> Result<SponsorState, String> {
        let (usdt, vault, me) = (self.config.usdt, self.config.vault, self.address());
        let (balance, allowance, fee, appointed) = tokio::try_join!(
            self.view(usdt, balanceOfCall { account: me }.abi_encode()),
            self.view(
                usdt,
                allowanceCall {
                    owner: me,
                    spender: vault
                }
                .abi_encode()
            ),
            self.view(vault, playFeeCall {}.abi_encode()),
            self.view(vault, relayerCall {}.abi_encode()),
        )?;
        let word = |bytes: Vec<u8>| {
            U256::try_from_be_slice(&bytes).ok_or("contract returned a bad number")
        };
        Ok(SponsorState {
            balance: word(balance)?,
            allowance: word(allowance)?,
            fee: word(fee)?,
            vault_relayer: Address::from_word(B256::from(word(appointed)?)),
        })
    }

    /// Plays this player has paid for or been given so far: the vault counts one per
    /// `payToPlayFor`/`playFor`, so the number survives a restart of this server.
    pub async fn plays_of(&self, player: Address) -> Result<U256, String> {
        let raw = self
            .view(self.config.vault, playNoncesCall { player }.abi_encode())
            .await?;
        U256::try_from_be_slice(&raw).ok_or_else(|| "contract returned a bad number".to_string())
    }

    /// The chain's current gas price (wei).
    pub async fn gas_price(&self) -> Result<U256, String> {
        if let Some(price) = self.gas_price_seen.fresh() {
            return Ok(price);
        }
        let price = quantity(&self.rpc("eth_gasPrice", json!([])).await?)?;
        self.gas_price_seen.keep(&price);
        Ok(price)
    }

    /// True when the relayer pays the play fees itself.
    pub fn sponsored(&self) -> bool {
        self.config.sponsored
    }

    /// Books room for `count` transactions for `player`, or says how long to wait.
    pub fn reserve(&self, player: Address, count: usize) -> Result<(), RelayError> {
        self.limiter
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .take(player, count, Instant::now())
            .map_err(RelayError::Limited)
    }

    /// The signed, encoded legacy transaction for a call.
    pub fn sign(
        &self,
        call: &RelayCall,
        nonce: u64,
        gas_price: u128,
        gas_limit: u64,
    ) -> Result<Vec<u8>, String> {
        let (to, data) = call.encode(&self.config);
        let tx = TxLegacy {
            chain_id: Some(self.config.chain_id),
            nonce,
            gas_price,
            gas_limit,
            to: TxKind::Call(to),
            value: U256::ZERO,
            input: data.into(),
        };
        let signature = self
            .key
            .sign_hash_sync(&tx.signature_hash())
            .map_err(|e| format!("signing failed: {e}"))?;
        Ok(TxEnvelope::from(tx.into_signed(signature)).encoded_2718())
    }

    /// Simulates, sends and waits for one call. Call [`Relayer::reserve`] first.
    pub async fn send(&self, call: RelayCall) -> Result<Receipt, RelayError> {
        let (to, data) = call.encode(&self.config);
        let request = json!([{ "from": self.address(), "to": to, "data": hex(&data) }]);
        let estimate = match self.rpc("eth_estimateGas", request).await {
            Ok(value) => quantity(&value).map_err(RelayError::Chain)?,
            Err(e) if e.contains("unreachable") || e.contains("bad reply") => {
                return Err(RelayError::Chain(e));
            }
            // Only a revert says the transaction would fail. A rate limit or any other
            // trouble of the RPC's is the chain not answering: the player may try again.
            Err(e) if crate::chain::is_revert(&e) => {
                return Err(RelayError::WouldFail(explain_revert(&e)));
            }
            Err(e) => return Err(RelayError::Chain(e)),
        };
        let gas_limit = call.gas_limit(u64::try_from(estimate).unwrap_or(u64::MAX));
        let price = self.gas_price().await.map_err(RelayError::Chain)?;
        // Head-room over the base fee, the same 20% the web app adds.
        let gas_price = u128::try_from(price)
            .unwrap_or(u128::MAX)
            .saturating_mul(12)
            / 10;

        let tx_hash = {
            let mut next = self.nonce.lock().await;
            let nonce = match *next {
                Some(nonce) => nonce,
                None => {
                    let count = self
                        .rpc(
                            "eth_getTransactionCount",
                            json!([self.address(), "pending"]),
                        )
                        .await
                        .map_err(RelayError::Chain)?;
                    u64::try_from(quantity(&count).map_err(RelayError::Chain)?).unwrap_or(0)
                }
            };
            let raw = self
                .sign(&call, nonce, gas_price, gas_limit)
                .map_err(RelayError::Chain)?;
            match self.rpc("eth_sendRawTransaction", json!([hex(&raw)])).await {
                Ok(hash) => {
                    *next = Some(nonce + 1);
                    // The transaction spends gas, and a play spends USDT.
                    self.balance_seen.forget();
                    self.sponsor_seen.forget();
                    hash.as_str().unwrap_or_default().to_string()
                }
                Err(e) => {
                    // Whatever went wrong, the local count can no longer be trusted.
                    *next = None;
                    return Err(RelayError::Chain(e));
                }
            }
        };

        let started = Instant::now();
        loop {
            let receipt = self
                .rpc_or_null("eth_getTransactionReceipt", json!([tx_hash]))
                .await
                .map_err(RelayError::Chain)?;
            if !receipt.is_null() {
                if receipt["status"].as_str() != Some("0x1") {
                    return Err(RelayError::WouldFail(
                        "the transaction reverted on chain".into(),
                    ));
                }
                let logs = receipt["logs"].as_array().cloned().unwrap_or_default();
                return Ok(Receipt { tx_hash, logs });
            }
            if started.elapsed() > self.receipt_timeout {
                return Err(RelayError::Chain(format!(
                    "transaction {tx_hash} was not mined in time"
                )));
            }
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
    }

    /// Like `rpc`, but a null result (receipt not there yet) is not an error.
    async fn rpc_or_null(&self, method: &str, params: Value) -> Result<Value, String> {
        match self.rpc(method, params).await {
            Err(e) if e.contains("gave no result") => Ok(Value::Null),
            other => other,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy_consensus::Transaction;
    use alloy_eips::eip2718::Decodable2718;
    use alloy_primitives::address;

    /// Anvil's first well-known test key. Public; never holds real funds.
    const TEST_KEY: &str = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
    const USDT: Address = address!("0x5FbDB2315678afecb367f032d93F642f64180aa3");
    const VAULT: Address = address!("0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0");
    const GUEST: Address = address!("0x70997970C51812dc3A010C7d01b50e0d17dc79C8");

    fn config() -> ChainConfig {
        ChainConfig {
            rpc_url: "http://unused".into(),
            public_rpc_url: "http://unused".into(),
            chain_id: 25925,
            usdt: USDT,
            levels: Address::ZERO,
            vault: VAULT,
            explorer_url: String::new(),
            tx_type: "legacy".into(),
            sponsored: false,
        }
    }

    /// An RPC that gives every method the same answer, and counts what it is asked.
    async fn counting_rpc(
        answer: fn(&str) -> Value,
    ) -> (String, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
        let asked = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = asked.clone();
        let app = axum::Router::new().route(
            "/",
            axum::routing::post(move |axum::Json(body): axum::Json<Value>| {
                let method = body["method"].as_str().unwrap_or_default().to_string();
                seen.lock().unwrap().push(method.clone());
                async move { axum::Json(answer(&method)) }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (url, asked)
    }

    #[tokio::test]
    async fn the_gas_price_and_the_relayers_balances_are_asked_once_in_thirty_seconds() {
        let (rpc_url, asked) = counting_rpc(|_| {
            json!({ "jsonrpc": "2.0", "id": 1, "result": format!("{:#x}", B256::from(U256::from(5))) })
        })
        .await;
        let config = ChainConfig {
            rpc_url,
            ..config()
        };
        let relayer = Relayer::new(TEST_KEY, config, 6, 600, U256::ZERO).unwrap();
        // The host screen asks every few seconds.
        for _ in 0..10 {
            assert_eq!(relayer.gas_price().await.unwrap(), U256::from(5));
            assert_eq!(relayer.balance().await.unwrap(), U256::from(5));
            assert_eq!(relayer.sponsor().await.unwrap().fee, U256::from(5));
        }
        let asked = asked.lock().unwrap().clone();
        let count = |method: &str| asked.iter().filter(|m| *m == method).count();
        assert_eq!(count("eth_gasPrice"), 1);
        assert_eq!(count("eth_getBalance"), 1);
        // The relayer's USDT, the allowance, the fee and the vault's relayer: four reads, once.
        assert_eq!(count("eth_call"), 4);
    }

    #[tokio::test]
    async fn a_rate_limited_rpc_is_the_chain_not_answering_and_not_a_transaction_that_would_fail() {
        let (rpc_url, _) = counting_rpc(|_| {
            json!({ "jsonrpc": "2.0", "id": 1, "error": { "code": -32005, "data": { "retryAfter": 0.01 }, "message": "Rate limit exceeded" } })
        })
        .await;
        let config1 = ChainConfig {
            rpc_url,
            ..config()
        };
        let relayer = Relayer::new(TEST_KEY, config1, 6, 600, U256::ZERO).unwrap();
        let play = RelayCall::PlayFor {
            player: GUEST,
            level_id: 1,
            deadline: 1,
            signature: vec![0x11; 65].into(),
        };
        match relayer.send(play.clone()).await {
            Err(RelayError::Chain(e)) => assert!(e.contains("Rate limit exceeded"), "{e}"),
            other => panic!(
                "expected a chain error, got {:?}",
                other.err().map(|e| format!("{e:?}"))
            ),
        }
        // A revert still is a transaction that would fail, with its reason.
        let (rpc_url, _) = counting_rpc(|_| {
            json!({ "jsonrpc": "2.0", "id": 1, "error": { "code": 3, "message": "execution reverted", "data": "0x5cd5d233" } })
        })
        .await;
        let config2 = ChainConfig {
            rpc_url,
            ..config()
        };
        let relayer = Relayer::new(TEST_KEY, config2, 6, 600, U256::ZERO).unwrap();
        match relayer.send(play).await {
            Err(RelayError::WouldFail(why)) => {
                assert!(why.contains("signature is not valid"), "{why}")
            }
            other => panic!(
                "expected a revert, got {:?}",
                other.err().map(|e| format!("{e:?}"))
            ),
        }
    }

    #[test]
    fn a_sponsored_play_goes_to_the_vault_as_play_for() {
        let call = RelayCall::PlayFor {
            player: GUEST,
            level_id: 3,
            deadline: 9,
            signature: Bytes::from(vec![7; 65]),
        };
        let (to, data) = call.encode(&config());
        assert_eq!(to, VAULT);
        assert_eq!(data[..4], playForCall::SELECTOR);
        let decoded = playForCall::abi_decode(&data).unwrap();
        assert_eq!(decoded.player, GUEST);
        assert_eq!(decoded.levelId, U256::from(3));
        assert_eq!(call.gas_limit(120_000), 120_000 * 13 / 10 + 80_000);
        let refused = format!(
            "execution reverted: 0x{}",
            alloy_primitives::hex::encode(NotRelayer::SELECTOR)
        );
        assert!(explain_revert(&refused).contains("setRelayer"));
    }

    fn every_call() -> Vec<RelayCall> {
        vec![
            RelayCall::FaucetTo { to: GUEST },
            RelayCall::Permit {
                owner: GUEST,
                deadline: 9,
                v: 27,
                r: B256::repeat_byte(1),
                s: B256::repeat_byte(2),
            },
            RelayCall::PayToPlayFor {
                player: GUEST,
                level_id: 3,
                deadline: 9,
                signature: Bytes::from(vec![7; 65]),
            },
            RelayCall::SubmitScoreFor {
                play_id: 5,
                score: 1234,
                deadline: 9,
                signature: Bytes::from(vec![7; 65]),
            },
            RelayCall::ClaimPrizeFor {
                level_id: 3,
                round: 0,
            },
        ]
    }

    #[test]
    fn every_call_goes_to_our_own_contracts_with_the_expected_function() {
        let selectors: Vec<[u8; 4]> = vec![
            faucetToCall::SELECTOR,
            permitCall::SELECTOR,
            payToPlayForCall::SELECTOR,
            submitScoreForCall::SELECTOR,
            claimPrizeForCall::SELECTOR,
        ];
        let targets = [USDT, USDT, VAULT, VAULT, VAULT];
        for ((call, selector), target) in every_call().iter().zip(selectors).zip(targets) {
            let (to, data) = call.encode(&config());
            assert_eq!(to, target, "{call:?}");
            assert_eq!(data[..4], selector, "{call:?}");
        }
    }

    #[test]
    fn closing_a_round_goes_to_the_vault_and_its_refusals_are_explained() {
        let (to, data) = RelayCall::CloseRound { level_id: 7 }.encode(&config());
        assert_eq!(to, VAULT);
        let decoded = closeRoundCall::abi_decode(&data).unwrap();
        assert_eq!(decoded.levelId, U256::from(7));
        for (selector, text) in [
            (NotLevelOwner::SELECTOR, "owner"),
            (RoundTooYoung::SELECTOR, "too young"),
            (RoundEmpty::SELECTOR, "nobody has paid"),
        ] {
            let error = format!(
                "execution reverted: 0x{}",
                alloy_primitives::hex::encode(selector)
            );
            assert!(explain_revert(&error).contains(text), "{error}");
        }
    }

    #[test]
    fn score_submissions_get_room_for_a_leaderboard_that_filled_up_meanwhile() {
        let calls = every_call();
        // Simulated on an empty board ~132k, mined on a full one ~190k (contracts/test/GasWorstCase.t.sol).
        assert!(calls[3].gas_limit(132_000) >= 132_000 + 300_000);
        assert!(calls[2].gas_limit(120_000) >= 120_000 + 80_000);
        assert_eq!(calls[0].gas_limit(50_000), 85_000);
        // Absurd estimates must not overflow.
        assert!(calls[3].gas_limit(u64::MAX) >= u64::MAX / 10);
    }

    #[test]
    fn a_permit_can_only_approve_the_vault() {
        let (_, data) = every_call()[1].encode(&config());
        let decoded = permitCall::abi_decode(&data).unwrap();
        assert_eq!(decoded.owner, GUEST);
        assert_eq!(decoded.spender, VAULT);
    }

    #[test]
    fn transactions_are_legacy_carry_no_value_and_recover_to_the_relayer() {
        let relayer = Relayer::new(TEST_KEY, config(), 6, 600, U256::ZERO).unwrap();
        for call in every_call() {
            let raw = relayer.sign(&call, 4, 36_000_000_000, 150_000).unwrap();
            let envelope = TxEnvelope::decode_2718(&mut raw.as_slice()).unwrap();
            assert!(envelope.is_legacy());
            assert_eq!(envelope.chain_id(), Some(25925));
            assert_eq!(envelope.nonce(), 4);
            assert_eq!(envelope.value(), U256::ZERO);
            assert_eq!(envelope.to(), Some(call.encode(&config()).0));
            let signer = envelope
                .signature()
                .recover_address_from_prehash(&envelope.signature_hash())
                .unwrap();
            assert_eq!(signer, relayer.address());
        }
    }

    #[test]
    fn a_bad_key_is_refused_without_echoing_it() {
        let error = Relayer::new("0xnot-a-key", config(), 6, 600, U256::ZERO)
            .err()
            .unwrap();
        assert!(!error.contains("not-a-key"));
    }

    #[test]
    fn the_limiter_caps_each_player_per_minute() {
        let mut limiter = Limiter::new(3, 100);
        let start = Instant::now();
        assert_eq!(limiter.take(GUEST, 2, start), Ok(()));
        assert_eq!(
            limiter.take(GUEST, 2, start),
            Err(61),
            "all or nothing: 2 more do not fit"
        );
        assert_eq!(
            limiter.take(GUEST, 1, start + Duration::from_secs(10)),
            Ok(())
        );
        assert_eq!(
            limiter.take(GUEST, 1, start + Duration::from_secs(30)),
            Err(31)
        );
        // Another player is not affected.
        assert_eq!(
            limiter.take(USDT, 3, start + Duration::from_secs(30)),
            Ok(())
        );
        // After the first two age out there is room again.
        assert_eq!(
            limiter.take(GUEST, 2, start + Duration::from_secs(60)),
            Ok(())
        );
        assert_eq!(
            limiter.take(GUEST, 1, start + Duration::from_secs(61)),
            Err(10)
        );
    }

    #[test]
    fn the_limiter_caps_everyone_together_and_forgets_idle_players() {
        let mut limiter = Limiter::new(2, 5);
        let start = Instant::now();
        for i in 0..5u8 {
            assert_eq!(limiter.take(Address::repeat_byte(i), 1, start), Ok(()));
        }
        assert_eq!(limiter.take(Address::repeat_byte(9), 1, start), Err(61));
        assert_eq!(limiter.players.len(), 5, "a refused player leaves no trace");
        assert_eq!(
            limiter.take(Address::repeat_byte(9), 1, start + Duration::from_secs(60)),
            Ok(())
        );
        assert_eq!(limiter.players.len(), 1);
    }

    #[test]
    fn reverts_are_explained() {
        let bad = format!(
            "chain RPC error: {{\"data\":\"0x{}\"}}",
            alloy_primitives::hex::encode(BadSignature::SELECTOR)
        );
        assert!(explain_revert(&bad).contains("signature is not valid"));
        assert_eq!(
            explain_revert("execution reverted"),
            "the transaction would fail"
        );
    }

    #[test]
    fn the_play_id_is_read_from_the_vaults_event_only() {
        let log = |address: Address, topic0: B256| json!({ "address": address, "topics": [topic0, format!("0x{:064x}", 42), "0x00", "0x00"] });
        let receipt = |logs| Receipt {
            tx_hash: String::new(),
            logs,
        };
        assert_eq!(
            receipt(vec![log(VAULT, Played::SIGNATURE_HASH)]).play_id(VAULT),
            Some(42)
        );
        assert_eq!(
            receipt(vec![log(USDT, Played::SIGNATURE_HASH)]).play_id(VAULT),
            None
        );
        assert_eq!(
            receipt(vec![log(VAULT, B256::repeat_byte(1))]).play_id(VAULT),
            None
        );
        assert_eq!(receipt(vec![]).play_id(VAULT), None);
    }
}
