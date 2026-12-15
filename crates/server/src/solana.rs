//! Cross-chain mirror: every level minted and every round closed on KUB is also written to
//! Solana devnet as a Memo transaction, so the same facts can be read on a second chain.
//!
//! Off unless `SOLANA_MIRROR=1`. Nothing here is ever waited for by a request: a memo is sent
//! from a task of its own, tried three times (the first try and two retries), and its outcome
//! is logged. A memo that failed all three stays in memory and is tried again every minute,
//! ten times at most. With Solana slow or down, KUB carries on exactly as without this module.
//!
//! The transaction is built by hand (one signer, one Memo instruction), so the server needs
//! no Solana SDK: an ed25519 signature, base58 and a JSON-RPC call are all there is to it.

use crate::config::ChainConfig;
use alloy_primitives::{Address, B256, U256};
use alloy_sol_types::{SolEvent, sol};
use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

sol! {
    event LevelMinted(uint256 indexed levelId, address indexed creator, bytes32 indexed beatmapHash, string uri);
    event RoundClosed(uint256 indexed levelId, uint256 indexed round, address indexed winner, uint256 prize);
}

/// The SPL Memo program (v2), the same address on every Solana cluster.
pub const MEMO_PROGRAM: &str = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
/// The first block of devnet. The mirror refuses to send anywhere else, so a wrong
/// `SOLANA_RPC_URL` can never spend real SOL.
pub const DEVNET_GENESIS: &str = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
pub const DEVNET_RPC: &str = "https://api.devnet.solana.com";
/// Where the keypair lives unless `SOLANA_KEYPAIR` names another file. `data/` is git-ignored.
pub const DEFAULT_KEYPAIR: &str = "data/solana-devnet.json";
/// Where transaction links point. `?cluster=devnet` is added by whoever builds the link.
pub const EXPLORER_URL: &str = "https://solscan.io";
/// A memo larger than this would not fit a transaction (1232 bytes with everything else).
const MAX_MEMO_BYTES: usize = 900;

/// The wallet that pays for and signs the memos. Read from a file in the Solana CLI's
/// format (a JSON array of 64 numbers: the 32-byte seed, then the public key).
pub struct Keypair(SigningKey);

impl Keypair {
    pub fn generate() -> Result<Keypair, String> {
        let mut seed = [0u8; 32];
        getrandom::fill(&mut seed).map_err(|e| format!("no randomness from the system: {e}"))?;
        Ok(Keypair(SigningKey::from_bytes(&seed)))
    }

    pub fn from_seed(seed: [u8; 32]) -> Keypair {
        Keypair(SigningKey::from_bytes(&seed))
    }

    /// Never echoes what the file holds, whatever is wrong with it.
    pub fn from_file(path: &Path) -> Result<Keypair, String> {
        let text = std::fs::read_to_string(path)
            .map_err(|e| format!("cannot read {}: {e}", path.display()))?;
        let bytes: Vec<u8> = serde_json::from_str(&text)
            .map_err(|_| format!("{} is not a Solana keypair file", path.display()))?;
        let (seed, public) = match bytes.len() {
            64 => bytes.split_at(32),
            _ => return Err(format!("{} is not a Solana keypair file", path.display())),
        };
        let key = Keypair::from_seed(seed.try_into().expect("32 bytes"));
        if key.public_bytes() != public {
            return Err(format!(
                "{}: the public key does not belong to the secret key",
                path.display()
            ));
        }
        Ok(key)
    }

    /// Writes the keypair to a file that must not exist yet, readable by its owner only.
    pub fn save_new(&self, path: &Path) -> Result<(), String> {
        use std::io::Write;
        if let Some(dir) = path.parent().filter(|dir| !dir.as_os_str().is_empty()) {
            std::fs::create_dir_all(dir)
                .map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
        }
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut bytes = self.0.to_bytes().to_vec();
        bytes.extend_from_slice(&self.public_bytes());
        let text = serde_json::to_string(&bytes).map_err(|e| e.to_string())?;
        options
            .open(path)
            .and_then(|mut file| file.write_all(text.as_bytes()))
            .map_err(|e| format!("cannot write {}: {e}", path.display()))
    }

    pub fn public_bytes(&self) -> [u8; 32] {
        self.0.verifying_key().to_bytes()
    }

    /// The address, as Solana writes it (base58).
    pub fn public_key(&self) -> String {
        bs58::encode(self.public_bytes()).into_string()
    }
}

/// A length the way Solana's wire format writes it: 7 bits a byte, low bits first.
fn compact_u16(mut value: usize, out: &mut Vec<u8>) {
    loop {
        let byte = (value & 0x7f) as u8;
        value >>= 7;
        if value == 0 {
            out.push(byte);
            return;
        }
        out.push(byte | 0x80);
    }
}

/// A signed legacy transaction with one instruction: the Memo program, called with `memo` and
/// the payer as its one signer. Returns the bytes to send and the signature (the id) in base58.
pub fn memo_transaction(key: &Keypair, blockhash: &[u8; 32], memo: &[u8]) -> (Vec<u8>, String) {
    let program: [u8; 32] = bs58::decode(MEMO_PROGRAM)
        .into_vec()
        .ok()
        .and_then(|bytes| bytes.try_into().ok())
        .expect("the memo program id is a 32-byte address");
    // Header: one signature needed, no read-only signer, one read-only account (the program).
    let mut message = vec![1, 0, 1];
    compact_u16(2, &mut message);
    message.extend_from_slice(&key.public_bytes());
    message.extend_from_slice(&program);
    message.extend_from_slice(blockhash);
    compact_u16(1, &mut message);
    // The instruction: program = account 1, accounts = [account 0, the payer], then the data.
    message.push(1);
    compact_u16(1, &mut message);
    message.push(0);
    compact_u16(memo.len(), &mut message);
    message.extend_from_slice(memo);

    let signature = key.0.sign(&message).to_bytes();
    let mut transaction = Vec::with_capacity(1 + 64 + message.len());
    compact_u16(1, &mut transaction);
    transaction.extend_from_slice(&signature);
    transaction.extend_from_slice(&message);
    (transaction, bs58::encode(signature).into_string())
}

/// What happened on KUB, as far as the memo tells it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MirrorEvent {
    /// "mint" or "close".
    pub event: &'static str,
    pub kub_chain: u64,
    pub kub_tx: String,
    pub level_id: u64,
    /// Known at once for a mint; looked up on KUB (a read) for a closed round.
    pub beatmap_hash: Option<String>,
    /// The round's winner and prize (USDT base units); only a closed round has them.
    pub winner: Option<String>,
    pub prize: Option<String>,
}

impl MirrorEvent {
    /// The memo's text. The keys and their order are part of what is promised on chain.
    pub fn memo(&self) -> String {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Memo<'a> {
            app: &'static str,
            event: &'a str,
            kub_chain: u64,
            kub_tx: &'a str,
            level_id: u64,
            beatmap_hash: &'a Option<String>,
            winner: &'a Option<String>,
            prize: &'a Option<String>,
        }
        serde_json::to_string(&Memo {
            app: "beatmint",
            event: self.event,
            kub_chain: self.kub_chain,
            kub_tx: &self.kub_tx,
            level_id: self.level_id,
            beatmap_hash: &self.beatmap_hash,
            winner: &self.winner,
            prize: &self.prize,
        })
        .expect("a memo of strings and numbers is always JSON")
    }
}

/// The mints and closed rounds among a KUB transaction's logs. Only logs of this deployment's
/// own two contracts count, so a look-alike event from another contract is never mirrored.
pub fn events_in(logs: &[Value], kub_tx: &str, chain: &ChainConfig) -> Vec<MirrorEvent> {
    let minted = format!("{:#x}", LevelMinted::SIGNATURE_HASH);
    let closed = format!("{:#x}", RoundClosed::SIGNATURE_HASH);
    logs.iter()
        .filter_map(|log| {
            let from: Address = log["address"].as_str()?.parse().ok()?;
            let topics: Vec<B256> = log["topics"]
                .as_array()?
                .iter()
                .map(|topic| topic.as_str()?.parse().ok())
                .collect::<Option<_>>()?;
            let [kind, level, _, last] = topics[..] else {
                return None;
            };
            let level_id = u64::try_from(U256::from_be_bytes(level.0)).ok()?;
            let event = |event, beatmap_hash, winner, prize| MirrorEvent {
                event,
                kub_chain: chain.chain_id,
                kub_tx: kub_tx.to_lowercase(),
                level_id,
                beatmap_hash,
                winner,
                prize,
            };
            let kind = format!("{kind:#x}");
            if from == chain.levels && kind == minted {
                Some(event("mint", Some(format!("{last:#x}")), None, None))
            } else if from == chain.vault && kind == closed {
                let data = alloy_primitives::hex::decode(log["data"].as_str()?).ok()?;
                let prize = U256::try_from_be_slice(&data)?;
                let winner = Address::from_word(last);
                Some(event(
                    "close",
                    None,
                    Some(format!("{winner:#x}")),
                    Some(prize.to_string()),
                ))
            } else {
                None
            }
        })
        .collect()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    /// Being sent, waiting for its turn, or kept in memory for a later try.
    Pending,
    /// On Solana: `signature` is the transaction.
    Confirmed,
    /// Given up after the retries and the later tries. KUB is not affected.
    Failed,
}

/// One memo and how far it got. This is what the web app is shown.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Mirror {
    pub event: String,
    pub kub_chain: u64,
    pub kub_tx: String,
    pub level_id: u64,
    pub status: Status,
    /// The Solana transaction, once there is one.
    pub signature: Option<String>,
}

impl Mirror {
    fn is(&self, event: &MirrorEvent) -> bool {
        self.event == event.event
            && self.kub_chain == event.kub_chain
            && self.level_id == event.level_id
            && self.kub_tx == event.kub_tx
    }
}

pub struct SolanaMirror {
    key: Keypair,
    http: reqwest::Client,
    rpc_url: String,
    /// Finished memos are appended here (one JSON object a line) and read back at the next
    /// start, so a level page still has its links after a restart. None: memory only.
    log: Option<PathBuf>,
    mirrors: std::sync::Mutex<Vec<Mirror>>,
    /// Set once the RPC has shown the devnet genesis hash.
    on_devnet: std::sync::atomic::AtomicBool,
    /// At most this many memos are on their way at once; the rest wait their turn.
    sending: tokio::sync::Semaphore,
    /// How long one RPC request may take.
    pub request_timeout: Duration,
    /// How long a sent transaction is watched before the try counts as failed.
    pub confirm_timeout: Duration,
    /// The pause before the first retry; the second waits twice as long.
    pub retry_delay: Duration,
    /// A memo that failed all its tries waits in memory and is tried again, once, after
    /// every pause of this length,
    pub requeue_delay: Duration,
    /// this many times at most. Only then is it given up for good.
    pub requeues: u32,
}

/// The first try and two retries.
pub const ATTEMPTS: u32 = 3;

impl SolanaMirror {
    pub fn new(key: Keypair, rpc_url: String, log: Option<PathBuf>) -> SolanaMirror {
        let mirrors = log
            .as_deref()
            .and_then(|path| std::fs::read_to_string(path).ok())
            .map(|text| {
                text.lines()
                    .filter_map(|line| serde_json::from_str::<Mirror>(line).ok())
                    .collect()
            })
            .unwrap_or_default();
        SolanaMirror {
            key,
            http: reqwest::Client::new(),
            rpc_url,
            log,
            mirrors: std::sync::Mutex::new(mirrors),
            on_devnet: false.into(),
            sending: tokio::sync::Semaphore::new(2),
            request_timeout: Duration::from_secs(8),
            confirm_timeout: Duration::from_secs(30),
            retry_delay: Duration::from_secs(2),
            requeue_delay: Duration::from_secs(60),
            requeues: 10,
        }
    }

    /// The mirror the environment asks for. `Ok(None)` when it is off, which is the default;
    /// `Err` says why it stays off although `SOLANA_MIRROR=1` (the server starts regardless).
    pub fn from_env(data_dir: &Path) -> Result<Option<SolanaMirror>, String> {
        SolanaMirror::from_settings(|name| std::env::var(name).ok(), data_dir)
    }

    /// The same, with the settings read through `get` instead of from the environment.
    pub fn from_settings(
        get: impl Fn(&str) -> Option<String>,
        data_dir: &Path,
    ) -> Result<Option<SolanaMirror>, String> {
        let var = |name: &str| {
            get(name)
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
        };
        match var("SOLANA_MIRROR").as_deref() {
            None | Some("0") => return Ok(None),
            Some("1") => {}
            Some(_) => return Err("SOLANA_MIRROR must be 0 or 1".into()),
        }
        let path = var("SOLANA_KEYPAIR").unwrap_or_else(|| DEFAULT_KEYPAIR.into());
        let key = Keypair::from_file(Path::new(&path))
            .map_err(|e| format!("{e} (make one with: just solana-keygen)"))?;
        Ok(Some(SolanaMirror::new(
            key,
            var("SOLANA_RPC_URL").unwrap_or_else(|| DEVNET_RPC.into()),
            Some(data_dir.join("solana-mirror.jsonl")),
        )))
    }

    pub fn address(&self) -> String {
        self.key.public_key()
    }

    pub fn rpc_url(&self) -> &str {
        &self.rpc_url
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<Mirror>> {
        self.mirrors
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// The memos of one level on one KUB chain, oldest first.
    pub fn of_level(&self, kub_chain: u64, level_id: u64) -> Vec<Mirror> {
        self.lock()
            .iter()
            .filter(|mirror| mirror.kub_chain == kub_chain && mirror.level_id == level_id)
            .cloned()
            .collect()
    }

    /// The memos of one KUB transaction.
    pub fn of_tx(&self, kub_chain: u64, kub_tx: &str) -> Vec<Mirror> {
        let kub_tx = kub_tx.to_lowercase();
        self.lock()
            .iter()
            .filter(|mirror| mirror.kub_chain == kub_chain && mirror.kub_tx == kub_tx)
            .cloned()
            .collect()
    }

    /// Starts sending the memo for `event` and returns at once; false when this event was
    /// taken before (each is mirrored once). `beatmap_hash` fills in the hash where the event
    /// has none; it runs in the task, never in the caller. Needs a Tokio runtime.
    pub fn enqueue<F>(self: &Arc<Self>, mut event: MirrorEvent, beatmap_hash: F) -> bool
    where
        F: Future<Output = Option<String>> + Send + 'static,
    {
        event.kub_tx = event.kub_tx.to_lowercase();
        {
            let mut mirrors = self.lock();
            if mirrors.iter().any(|mirror| mirror.is(&event)) {
                return false;
            }
            mirrors.push(Mirror {
                event: event.event.to_string(),
                kub_chain: event.kub_chain,
                kub_tx: event.kub_tx.clone(),
                level_id: event.level_id,
                status: Status::Pending,
                signature: None,
            });
        }
        let mirror = self.clone();
        tokio::spawn(async move {
            if event.beatmap_hash.is_none() {
                event.beatmap_hash = beatmap_hash.await;
            }
            let memo = event.memo();
            let what = format!(
                "{} of level {} (KUB tx {})",
                event.event, event.level_id, event.kub_tx
            );
            let mut outcome = mirror.send_memo(&memo).await;
            // Still not on Solana: the memo stays here, in memory (shown as pending), and is
            // tried once more after each pause. The task waits; nothing else does.
            let mut again = 0;
            while outcome.is_err() && again < mirror.requeues {
                again += 1;
                eprintln!(
                    "solana mirror: {what} is kept for another try in {} s ({again} of {})",
                    mirror.requeue_delay.as_secs(),
                    mirror.requeues
                );
                tokio::time::sleep(mirror.requeue_delay).await;
                outcome = mirror.send_memo_in(&memo, 1).await;
            }
            match &outcome {
                Ok(signature) => println!("solana mirror: {what} is on devnet as {signature}"),
                Err(e) => eprintln!(
                    "solana mirror: gave up on {what} after {} tries: {e}. KUB is not affected",
                    ATTEMPTS + again
                ),
            }
            mirror.finish(&event, outcome.ok());
        });
        true
    }

    fn finish(&self, event: &MirrorEvent, signature: Option<String>) {
        let done = {
            let mut mirrors = self.lock();
            let Some(mirror) = mirrors.iter_mut().find(|mirror| mirror.is(event)) else {
                return;
            };
            mirror.status = match signature {
                Some(_) => Status::Confirmed,
                None => Status::Failed,
            };
            mirror.signature = signature;
            mirror.clone()
        };
        // A failed memo is not written down: after a restart it may be asked for again.
        if let (Some(path), Status::Confirmed) = (&self.log, done.status) {
            use std::io::Write;
            let line = serde_json::to_string(&done).unwrap_or_default();
            let written = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
                .and_then(|mut file| writeln!(file, "{line}"));
            if let Err(e) = written {
                eprintln!("solana mirror: cannot write {}: {e}", path.display());
            }
        }
    }

    /// Sends one memo and waits until devnet has confirmed it: up to [`ATTEMPTS`] tries, each
    /// with a fresh blockhash. Returns the transaction's signature.
    pub async fn send_memo(&self, memo: &str) -> Result<String, String> {
        self.send_memo_in(memo, ATTEMPTS).await
    }

    /// The same with `attempts` tries. No more than two memos are being sent at any moment.
    pub async fn send_memo_in(&self, memo: &str, attempts: u32) -> Result<String, String> {
        if memo.len() > MAX_MEMO_BYTES {
            return Err(format!("the memo is {} bytes, too long", memo.len()));
        }
        let _turn = self.sending.acquire().await.map_err(|e| e.to_string())?;
        let mut last = String::new();
        for attempt in 1..=attempts {
            if attempt > 1 {
                tokio::time::sleep(self.retry_delay * (attempt - 1)).await;
            }
            match self.try_send(memo).await {
                Ok(signature) => return Ok(signature),
                Err(e) => {
                    eprintln!("solana mirror: try {attempt} of {attempts} failed: {e}");
                    last = e;
                }
            }
        }
        Err(last)
    }

    async fn try_send(&self, memo: &str) -> Result<String, String> {
        self.check_devnet().await?;
        let latest = self
            .rpc("getLatestBlockhash", json!([{ "commitment": "confirmed" }]))
            .await?;
        let blockhash: [u8; 32] = latest["value"]["blockhash"]
            .as_str()
            .and_then(|text| bs58::decode(text).into_vec().ok())
            .and_then(|bytes| bytes.try_into().ok())
            .ok_or("Solana RPC sent no blockhash")?;
        let (transaction, signature) = memo_transaction(&self.key, &blockhash, memo.as_bytes());
        let encoded = base64::engine::general_purpose::STANDARD.encode(transaction);
        self.rpc(
            "sendTransaction",
            json!([encoded, { "encoding": "base64", "preflightCommitment": "confirmed" }]),
        )
        .await?;
        let started = Instant::now();
        loop {
            // A status that cannot be read is not a failure yet: ask again until time is up.
            if let Ok(statuses) = self.rpc("getSignatureStatuses", json!([[signature]])).await {
                let status = &statuses["value"][0];
                if !status.is_null() {
                    if !status["err"].is_null() {
                        return Err(format!("the transaction failed: {}", status["err"]));
                    }
                    if matches!(
                        status["confirmationStatus"].as_str(),
                        Some("confirmed" | "finalized")
                    ) {
                        return Ok(signature);
                    }
                }
            }
            if started.elapsed() >= self.confirm_timeout {
                return Err(format!("{signature} was not confirmed in time"));
            }
            tokio::time::sleep(Duration::from_millis(700).min(self.confirm_timeout)).await;
        }
    }

    /// Refuses any cluster but devnet. Asked until it has been answered once.
    async fn check_devnet(&self) -> Result<(), String> {
        use std::sync::atomic::Ordering;
        if self.on_devnet.load(Ordering::Relaxed) {
            return Ok(());
        }
        let genesis = self.rpc("getGenesisHash", json!([])).await?;
        if genesis.as_str() != Some(DEVNET_GENESIS) {
            return Err("SOLANA_RPC_URL is not Solana devnet: nothing is sent there".into());
        }
        self.on_devnet.store(true, Ordering::Relaxed);
        Ok(())
    }

    /// Lamports the wallet holds (1 SOL = 1,000,000,000).
    pub async fn balance(&self) -> Result<u64, String> {
        let reply = self
            .rpc(
                "getBalance",
                json!([self.address(), { "commitment": "confirmed" }]),
            )
            .await?;
        reply["value"]
            .as_u64()
            .ok_or_else(|| "Solana RPC sent no balance".to_string())
    }

    /// Asks the devnet faucet for `lamports` and waits until they have arrived.
    pub async fn airdrop(&self, lamports: u64) -> Result<String, String> {
        self.check_devnet().await?;
        let before = self.balance().await?;
        let reply = self
            .rpc("requestAirdrop", json!([self.address(), lamports]))
            .await?;
        let signature = reply.as_str().unwrap_or_default().to_string();
        let started = Instant::now();
        while started.elapsed() < self.confirm_timeout {
            tokio::time::sleep(Duration::from_secs(1)).await;
            if self.balance().await.is_ok_and(|now| now > before) {
                return Ok(signature);
            }
        }
        Err(format!("the airdrop {signature} has not arrived yet"))
    }

    async fn rpc(&self, method: &str, params: Value) -> Result<Value, String> {
        let body = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
        let response: Value = self
            .http
            .post(&self.rpc_url)
            .json(&body)
            .timeout(self.request_timeout)
            .send()
            .await
            .map_err(|e| format!("Solana RPC unreachable on {method}: {}", e.without_url()))?
            .json()
            .await
            .map_err(|e| {
                format!(
                    "Solana RPC sent a bad reply to {method}: {}",
                    e.without_url()
                )
            })?;
        if let Some(error) = response.get("error") {
            // The message says it all; the rest (simulation logs, balances) would fill the log.
            let text = match error["message"].as_str() {
                Some(message) => message.to_string(),
                None => error.to_string(),
            };
            return Err(format!("Solana RPC error on {method}: {text}"));
        }
        response
            .get("result")
            .cloned()
            .ok_or_else(|| format!("Solana RPC gave no result for {method}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signature, Verifier, VerifyingKey};

    fn key() -> Keypair {
        Keypair::from_seed([7; 32])
    }

    #[test]
    fn lengths_are_written_seven_bits_at_a_time() {
        for (value, bytes) in [
            (0usize, vec![0u8]),
            (5, vec![5]),
            (127, vec![0x7f]),
            (128, vec![0x80, 0x01]),
            (300, vec![0xac, 0x02]),
            (16384, vec![0x80, 0x80, 0x01]),
        ] {
            let mut out = Vec::new();
            compact_u16(value, &mut out);
            assert_eq!(out, bytes, "{value}");
        }
    }

    #[test]
    fn a_memo_transaction_has_one_signer_one_instruction_and_a_signature_that_verifies() {
        let memo = "x".repeat(300);
        let blockhash = [9u8; 32];
        let (transaction, id) = memo_transaction(&key(), &blockhash, memo.as_bytes());
        assert_eq!(transaction[0], 1, "one signature");
        let (signature, message) = transaction[1..].split_at(64);
        assert_eq!(bs58::encode(signature).into_string(), id);
        VerifyingKey::from_bytes(&key().public_bytes())
            .unwrap()
            .verify(
                message,
                &Signature::from_bytes(signature.try_into().unwrap()),
            )
            .expect("the payer signed the message");

        assert_eq!(message[..4], [1, 0, 1, 2], "header, then two accounts");
        assert_eq!(message[4..36], key().public_bytes());
        assert_eq!(
            bs58::encode(&message[36..68]).into_string(),
            MEMO_PROGRAM,
            "the only program called is Memo"
        );
        assert_eq!(message[68..100], blockhash);
        // One instruction: program 1, one account (0, the payer), 300 bytes of data.
        assert_eq!(message[100..106], [1, 1, 1, 0, 0xac, 0x02]);
        assert_eq!(&message[106..], memo.as_bytes());
        assert!(transaction.len() <= 1232, "fits a Solana packet");
    }

    #[test]
    fn the_memo_has_the_promised_keys_in_the_promised_order() {
        let mint = MirrorEvent {
            event: "mint",
            kub_chain: 25925,
            kub_tx: format!("0x{}", "ab".repeat(32)),
            level_id: 7,
            beatmap_hash: Some(format!("0x{}", "cd".repeat(32))),
            winner: None,
            prize: None,
        };
        assert_eq!(
            mint.memo(),
            format!(
                r#"{{"app":"beatmint","event":"mint","kubChain":25925,"kubTx":"0x{}","levelId":7,"beatmapHash":"0x{}","winner":null,"prize":null}}"#,
                "ab".repeat(32),
                "cd".repeat(32)
            )
        );
        let close = MirrorEvent {
            event: "close",
            winner: Some(format!("0x{}", "11".repeat(20))),
            prize: Some("300000".into()),
            ..mint
        };
        let memo: Value = serde_json::from_str(&close.memo()).unwrap();
        assert_eq!(memo["event"], "close");
        assert_eq!(memo["winner"], format!("0x{}", "11".repeat(20)));
        assert_eq!(memo["prize"], "300000");
        assert!(close.memo().len() < MAX_MEMO_BYTES);
    }

    fn chain() -> ChainConfig {
        ChainConfig {
            rpc_url: "http://unused".into(),
            public_rpc_url: "http://unused".into(),
            chain_id: 25925,
            usdt: Address::repeat_byte(1),
            levels: Address::repeat_byte(2),
            vault: Address::repeat_byte(3),
            explorer_url: String::new(),
            tx_type: "legacy".into(),
            sponsored: false,
        }
    }

    fn word(value: u64) -> String {
        format!("{:#x}", B256::from(U256::from(value)))
    }

    #[test]
    fn mints_and_closed_rounds_are_read_from_our_own_contracts_logs_only() {
        let chain = chain();
        let hash = format!("{:#x}", B256::repeat_byte(0xcd));
        let winner = Address::repeat_byte(0x11);
        let minted = |from: Address| {
            json!({
                "address": from,
                "topics": [LevelMinted::SIGNATURE_HASH, word(7), winner.into_word(), hash],
                "data": "0x",
            })
        };
        let closed = |from: Address| {
            json!({
                "address": from,
                "topics": [RoundClosed::SIGNATURE_HASH, word(7), word(0), winner.into_word()],
                "data": word(300_000),
            })
        };
        let logs = [
            minted(chain.levels),
            closed(chain.vault),
            // The same events from contracts that are not ours, and one that is nothing.
            minted(chain.vault),
            closed(chain.levels),
            minted(Address::repeat_byte(9)),
            json!({ "address": chain.vault, "topics": [word(1)], "data": "0x" }),
        ];
        let events = events_in(&logs, "0xABCD", &chain);
        assert_eq!(events.len(), 2, "{events:?}");
        assert_eq!(
            events[0],
            MirrorEvent {
                event: "mint",
                kub_chain: 25925,
                kub_tx: "0xabcd".into(),
                level_id: 7,
                beatmap_hash: Some(hash),
                winner: None,
                prize: None,
            }
        );
        assert_eq!(events[1].event, "close");
        assert_eq!(events[1].winner, Some(format!("{winner:#x}")));
        assert_eq!(events[1].prize.as_deref(), Some("300000"));
        assert_eq!(events[1].beatmap_hash, None);
    }

    #[test]
    fn a_keypair_file_round_trips_and_a_broken_one_is_refused_without_being_shown() {
        let dir = std::env::temp_dir().join(format!("beatmint-solana-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("key.json");
        let made = Keypair::generate().unwrap();
        made.save_new(&path).unwrap();
        assert_eq!(
            Keypair::from_file(&path).unwrap().public_key(),
            made.public_key()
        );
        assert!(
            made.save_new(&path).is_err(),
            "an existing keypair is never overwritten"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600, "only the owner reads the keypair");
        }
        // A file whose two halves do not belong together.
        let mut bytes = vec![5u8; 32];
        bytes.extend_from_slice(&made.public_bytes());
        let broken = dir.join("broken.json");
        std::fs::write(&broken, serde_json::to_string(&bytes).unwrap()).unwrap();
        let error = Keypair::from_file(&broken).err().unwrap();
        assert!(error.contains("does not belong"), "{error}");
        assert!(!error.contains("5,5"), "{error}");
        std::fs::write(&broken, "[1,2,3]").unwrap();
        assert!(Keypair::from_file(&broken).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_known_seed_gives_the_address_the_solana_tools_give() {
        // RFC 8032, test 1: this seed and public key belong together.
        let seed = alloy_primitives::hex::decode(
            "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
        )
        .unwrap();
        let public = alloy_primitives::hex::decode(
            "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
        )
        .unwrap();
        let key = Keypair::from_seed(seed.try_into().unwrap());
        assert_eq!(key.public_bytes().to_vec(), public);
        assert_eq!(key.public_key(), bs58::encode(public).into_string());
    }
}
