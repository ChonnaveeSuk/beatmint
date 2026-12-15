//! Everything the server is told from outside comes from environment variables.

use alloy_primitives::{Address, U256};
use std::path::PathBuf;

#[derive(Clone, Debug)]
pub struct ChainConfig {
    pub rpc_url: String,
    /// The RPC address browsers are told to use. Usually the same; a path such as `/rpc`
    /// when the web server proxies a chain that phones cannot reach directly (local anvil).
    pub public_rpc_url: String,
    pub chain_id: u64,
    pub usdt: Address,
    pub levels: Address,
    pub vault: Address,
    /// Base URL of a block explorer, empty when the chain has none (local anvil).
    pub explorer_url: String,
    /// Transaction format the web app should use: "auto" or "legacy".
    pub tx_type: String,
    /// True on KUB Mainnet: the token is real USDT without a faucet or `permit`, so the
    /// relayer pays each guest's play fee itself (`playFor`) instead of funding the guest.
    pub sponsored: bool,
}

#[derive(Clone, Debug)]
pub struct Config {
    pub port: u16,
    pub data_dir: PathBuf,
    /// WEB_DIR: the built web app (web/dist). When set, this server serves the site as well
    /// as the API, so one process behind one address is the whole product.
    pub web_dir: Option<PathBuf>,
    /// Where browsers reach this server; token URIs are built from it.
    pub public_base_url: String,
    /// ALLOW_TEMPORARY_TOKEN_URI=1: let levels be minted on a real chain although
    /// `public_base_url` will stop working (a throwaway test mint).
    pub allow_temporary_token_uri: bool,
    /// AUDIO_OPUS_KBPS: bitrate of the smaller Opus copy made of each level's song (needs
    /// ffmpeg). 0 turns it off; the original is then all there is.
    pub audio_opus_kbps: u32,
    /// FFMPEG: the ffmpeg program to run.
    pub ffmpeg: String,
    /// Seconds a signed score stays valid.
    pub score_ttl_seconds: u64,
    /// MOCK_AI=1: songs and commentary come from built-in stand-ins, no outside API is called.
    pub mock_ai: bool,
    /// Every level has a boss to fight. On by default; with BOSS_MODE=0 nothing of the boss
    /// is shown and new levels are charted exactly as before.
    pub boss_mode: bool,
    /// PUBLIC_CREATE: players may make levels from the home screen. On by default; with
    /// PUBLIC_CREATE=0 only the host screen makes levels and `POST /api/songs` answers 403.
    pub public_create: bool,
    /// PUBLIC_SONG_COOLDOWN_SECS: seconds one player (a network address, a guest wallet)
    /// waits between two new songs made from the home screen. 0 means no wait.
    pub public_song_cooldown_secs: u64,
    /// PUBLIC_SONGS_PER_HOUR: new songs all players together may have made in an hour.
    /// Songs made from the host screen are not counted.
    pub public_songs_per_hour: usize,
    /// PUBLIC_LEVELS_PER_HOUR: new levels one network address may store in an hour.
    /// Levels from the host screen are not counted.
    pub public_levels_per_hour: usize,
    /// PUBLIC_LEVELS_MAX_MB: once the stored levels take this much disk, only the host
    /// screen adds new ones.
    pub public_levels_max_mb: u64,
    /// How long the mock pretends to spend reading the prompt.
    pub mock_ai_delay_ms: u64,
    /// How long the mock pretends to spend composing; real music generation takes far longer than planning.
    pub mock_ai_compose_delay_ms: u64,
    /// Relayed transactions one guest may cause per minute.
    pub relayer_max_tx_per_minute: usize,
    /// Relayed transactions all guests together may cause per minute.
    pub relayer_max_tx_per_minute_total: usize,
    /// The host screen warns when the relayer's gas coin balance drops below this (wei).
    /// RELAYER_LOW_BALANCE; default 0.5, on mainnet 0.15.
    pub relayer_low_balance_wei: U256,
    /// SPONSORED_PLAYS_PER_GUEST: on mainnet, plays the relayer pays for one guest wallet
    /// before it refuses. Default 3.
    pub sponsored_plays_per_guest: u64,
    /// None until the contracts are deployed and their addresses are set.
    pub chain: Option<ChainConfig>,
}

/// True for an address that will not outlive this run or cannot be reached by others:
/// this machine, a private network, or a Cloudflare quick tunnel. A token URI built from
/// it is written into the NFT for good and would point nowhere afterwards.
pub fn is_temporary_url(url: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url) else {
        return true;
    };
    match parsed.host() {
        None => true,
        Some(url::Host::Ipv4(ip)) => {
            ip.is_loopback() || ip.is_private() || ip.is_link_local() || ip.is_unspecified()
        }
        Some(url::Host::Ipv6(ip)) => {
            ip.is_loopback() || ip.is_unspecified() || (ip.segments()[0] & 0xfe00) == 0xfc00
        }
        Some(url::Host::Domain(name)) => {
            let name = name.trim_end_matches('.').to_ascii_lowercase();
            name == "localhost"
                || !name.contains('.')
                || [
                    ".localhost",
                    ".local",
                    ".trycloudflare.com",
                    ".test",
                    ".invalid",
                ]
                .iter()
                .any(|suffix| name.ends_with(suffix))
        }
    }
}

impl Config {
    /// Why minting is refused right now, if it is: on a real chain a token URI is permanent,
    /// so it must not be built from an address that is about to disappear.
    pub fn mint_blocker(&self) -> Option<&'static str> {
        let real_chain = self
            .chain
            .as_ref()
            .is_some_and(|chain| chain.chain_id != 31337);
        (real_chain && !self.allow_temporary_token_uri && is_temporary_url(&self.public_base_url))
            .then_some("temporary_public_url")
    }
}

fn var(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn address(name: &str) -> Result<Option<Address>, String> {
    match var(name) {
        None => Ok(None),
        Some(text) => text
            .parse()
            .map(Some)
            .map_err(|_| format!("{name} is not a valid address")),
    }
}

/// KUB chains get legacy transactions unless told otherwise: that is what the KUB docs
/// prescribe and what deploys use. Anywhere else (local anvil) the chain decides.
pub fn default_tx_type(chain_id: u64) -> &'static str {
    const KUB_MAINNET: u64 = 96;
    const KUB_TESTNET: u64 = 25925;
    if chain_id == KUB_MAINNET || chain_id == KUB_TESTNET {
        "legacy"
    } else {
        "auto"
    }
}

/// KUB_NETWORK: the one setting that picks the chain. Empty or "testnet" is KUB Testnet
/// (25925), "mainnet" is KUB Mainnet (96).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Network {
    Testnet,
    Mainnet,
}

impl Network {
    pub fn parse(text: Option<&str>) -> Result<Network, String> {
        match text {
            None | Some("testnet") => Ok(Network::Testnet),
            Some("mainnet") => Ok(Network::Mainnet),
            Some(_) => Err("KUB_NETWORK must be testnet or mainnet".into()),
        }
    }

    pub fn chain_id(self) -> u64 {
        match self {
            Network::Testnet => 25925,
            Network::Mainnet => 96,
        }
    }

    /// The variable that replaces the default RPC address of this network.
    pub fn rpc_variable(self) -> &'static str {
        match self {
            Network::Testnet => "KUB_TESTNET_RPC_URL",
            Network::Mainnet => "KUB_MAINNET_RPC_URL",
        }
    }

    pub fn default_rpc_url(self) -> &'static str {
        match self {
            Network::Testnet => "https://rpc-testnet.bitkubchain.io",
            Network::Mainnet => "https://rpc.bitkubchain.io",
        }
    }

    pub fn explorer_url(self) -> &'static str {
        match self {
            Network::Testnet => "https://testnet.kubscan.com",
            Network::Mainnet => "https://www.kubscan.com",
        }
    }
}

/// The three contract addresses from a deployment file (deployments/mainnet.json, written by
/// `just deploy-mainnet`). No file means nothing is deployed yet. A file made for another
/// chain is refused.
pub fn read_deployment(
    file: &std::path::Path,
    chain_id: u64,
) -> Result<Option<(Address, Address, Address)>, String> {
    let text = match std::fs::read_to_string(file) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("{}: {error}", file.display())),
    };
    let json: serde_json::Value =
        serde_json::from_str(&text).map_err(|error| format!("{}: {error}", file.display()))?;
    if json["chainId"].as_u64() != Some(chain_id) {
        return Err(format!(
            "{} is not a deployment on chain {chain_id}",
            file.display()
        ));
    }
    let field = |name: &str| {
        json[name]
            .as_str()
            .and_then(|text| text.parse::<Address>().ok())
            .ok_or_else(|| format!("{}: {name} is not a valid address", file.display()))
    };
    Ok(Some((
        field("usdt")?,
        field("levelNft")?,
        field("arcadeVault")?,
    )))
}

impl Config {
    pub fn from_env() -> Result<Config, String> {
        let number = |name: &str, default: u64| match var(name) {
            None => Ok(default),
            Some(text) => text
                .parse::<u64>()
                .map_err(|_| format!("{name} must be a whole number")),
        };
        let port = number("PORT", 8787)?;
        let network = Network::parse(var("KUB_NETWORK").as_deref())?;
        // CHAIN_ID set by hand means a chain of its own (local anvil): the addresses then
        // come from the environment whatever KUB_NETWORK says.
        let custom_chain = var("CHAIN_ID").is_some();
        let addresses = if network == Network::Mainnet && !custom_chain {
            // Mainnet addresses live in a file of their own, so the testnet addresses in
            // .env can never be used on mainnet by mistake.
            let file = var("DEPLOYMENTS_FILE").unwrap_or_else(|| "deployments/mainnet.json".into());
            read_deployment(std::path::Path::new(&file), network.chain_id())?
        } else {
            match (
                address("MOCK_USDT_ADDRESS")?,
                address("LEVEL_NFT_ADDRESS")?,
                address("ARCADE_VAULT_ADDRESS")?,
            ) {
                (Some(usdt), Some(levels), Some(vault)) => Some((usdt, levels, vault)),
                _ => None,
            }
        };
        let chain = match addresses {
            Some((usdt, levels, vault)) => {
                let chain_id = match (custom_chain, network) {
                    (true, _) => number("CHAIN_ID", 0)?,
                    (false, Network::Testnet) => number("KUB_TESTNET_CHAIN_ID", 25925)?,
                    (false, Network::Mainnet) => network.chain_id(),
                };
                let rpc_url = var("RPC_URL")
                    .or_else(|| var(network.rpc_variable()))
                    .unwrap_or_else(|| network.default_rpc_url().into());
                Some(ChainConfig {
                    sponsored: network == Network::Mainnet && !custom_chain,
                    public_rpc_url: var("PUBLIC_RPC_URL").unwrap_or_else(|| rpc_url.clone()),
                    rpc_url,
                    chain_id,
                    usdt,
                    levels,
                    vault,
                    explorer_url: var("EXPLORER_URL").unwrap_or_else(|| match chain_id {
                        25925 => Network::Testnet.explorer_url().into(),
                        96 => Network::Mainnet.explorer_url().into(),
                        _ => String::new(),
                    }),
                    tx_type: match var("TX_TYPE").as_deref() {
                        None => default_tx_type(chain_id).into(),
                        Some("auto") => "auto".into(),
                        Some("legacy") => "legacy".into(),
                        Some(_) => return Err("TX_TYPE must be auto or legacy".into()),
                    },
                })
            }
            _ => None,
        };
        Ok(Config {
            port: u16::try_from(port).map_err(|_| "PORT is out of range".to_string())?,
            data_dir: var("DATA_DIR").unwrap_or_else(|| "data".into()).into(),
            web_dir: var("WEB_DIR").map(PathBuf::from),
            public_base_url: var("PUBLIC_BASE_URL")
                .unwrap_or_else(|| "http://localhost:5173".into())
                .trim_end_matches('/')
                .to_string(),
            allow_temporary_token_uri: var("ALLOW_TEMPORARY_TOKEN_URI").as_deref() == Some("1"),
            audio_opus_kbps: match number("AUDIO_OPUS_KBPS", 64)? {
                0 => 0,
                kbps @ 16..=256 => kbps as u32,
                _ => return Err("AUDIO_OPUS_KBPS must be 0 (off) or between 16 and 256".into()),
            },
            ffmpeg: var("FFMPEG").unwrap_or_else(|| "ffmpeg".into()),
            score_ttl_seconds: number("SCORE_TTL_SECONDS", 600)?,
            mock_ai: match var("MOCK_AI").as_deref() {
                None | Some("0") => false,
                Some("1") => true,
                Some(_) => return Err("MOCK_AI must be 0 or 1".into()),
            },
            // On unless switched off: the boss fight is the game as it is shown on stage.
            boss_mode: match var("BOSS_MODE").as_deref() {
                Some("0") => false,
                None | Some("1") => true,
                Some(_) => return Err("BOSS_MODE must be 0 or 1".into()),
            },
            // On unless switched off: a player making a level and earning from it is the game.
            public_create: match var("PUBLIC_CREATE").as_deref() {
                Some("0") => false,
                None | Some("1") => true,
                Some(_) => return Err("PUBLIC_CREATE must be 0 or 1".into()),
            },
            public_song_cooldown_secs: number(
                "PUBLIC_SONG_COOLDOWN_SECS",
                crate::song_limits::DEFAULT_COOLDOWN_SECS,
            )?,
            public_songs_per_hour: number(
                "PUBLIC_SONGS_PER_HOUR",
                crate::song_limits::DEFAULT_PER_HOUR as u64,
            )? as usize,
            public_levels_per_hour: number(
                "PUBLIC_LEVELS_PER_HOUR",
                crate::level_limits::DEFAULT_PER_HOUR as u64,
            )? as usize,
            public_levels_max_mb: number(
                "PUBLIC_LEVELS_MAX_MB",
                crate::level_limits::DEFAULT_MAX_MB,
            )?,
            mock_ai_delay_ms: number("MOCK_AI_DELAY_MS", 1500)?,
            // Measured on 6 Dec 2026: the music service took 6.4 s for a 45 s song. With the
            // 1.5 s above, a mock level takes about as long as a real one made without waiting
            // for Claude.
            mock_ai_compose_delay_ms: number("MOCK_AI_COMPOSE_DELAY_MS", 6500)?,
            relayer_max_tx_per_minute: number("RELAYER_MAX_TX_PER_MINUTE", 8)? as usize,
            relayer_max_tx_per_minute_total: number("RELAYER_MAX_TX_PER_MINUTE_TOTAL", 600)?
                as usize,
            relayer_low_balance_wei: alloy_primitives::utils::parse_ether(
                &var("RELAYER_LOW_BALANCE").unwrap_or_else(|| {
                    // Real KUB is scarce: on mainnet the warning comes later.
                    match chain.as_ref().is_some_and(|chain| chain.sponsored) {
                        true => "0.15".into(),
                        false => "0.5".into(),
                    }
                }),
            )
            .map_err(|_| {
                "RELAYER_LOW_BALANCE must be an amount of the gas coin, such as 0.5".to_string()
            })?,
            sponsored_plays_per_guest: number("SPONSORED_PLAYS_PER_GUEST", 3)?,
            chain,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{Network, default_tx_type, is_temporary_url, read_deployment};

    #[test]
    fn the_network_setting_picks_the_chain() {
        assert_eq!(Network::parse(None), Ok(Network::Testnet));
        assert_eq!(Network::parse(Some("testnet")), Ok(Network::Testnet));
        assert_eq!(Network::parse(Some("mainnet")), Ok(Network::Mainnet));
        assert!(Network::parse(Some("Mainnet ")).is_err());
        assert_eq!(Network::Testnet.chain_id(), 25925);
        assert_eq!(Network::Mainnet.chain_id(), 96);
        assert_eq!(
            Network::Mainnet.default_rpc_url(),
            "https://rpc.bitkubchain.io"
        );
        assert_eq!(Network::Mainnet.explorer_url(), "https://www.kubscan.com");
    }

    #[test]
    fn a_deployment_file_is_read_only_for_its_own_chain() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join(format!(
            "../../target/tmp/deployment-test-{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("mainnet.json");
        assert_eq!(read_deployment(&file, 96), Ok(None));
        std::fs::write(
            &file,
            r#"{"chainId":96,"usdt":"0x5FbDB2315678afecb367f032d93F642f64180aa3","levelNft":"0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512","arcadeVault":"0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0"}"#,
        )
        .unwrap();
        let (usdt, levels, vault) = read_deployment(&file, 96).unwrap().unwrap();
        assert_eq!(
            format!("{usdt:#x}"),
            "0x5fbdb2315678afecb367f032d93f642f64180aa3"
        );
        assert_eq!(
            format!("{levels:#x}"),
            "0xe7f1725e7734ce288f8367e1bb143e90bb3f0512"
        );
        assert_eq!(
            format!("{vault:#x}"),
            "0x9fe46736679d2d9a65f0992f2272de9f3c7fa6e0"
        );
        assert!(read_deployment(&file, 25925).is_err());
        std::fs::write(&file, r#"{"chainId":96,"usdt":"0x1"}"#).unwrap();
        assert!(read_deployment(&file, 96).is_err());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn addresses_that_will_not_last_are_recognised() {
        for url in [
            "http://localhost:8787",
            "http://127.0.0.1:4173",
            "http://[::1]:8787",
            "http://192.168.1.20:4173",
            "http://10.0.0.5",
            "http://172.20.1.1:8787",
            "http://169.254.10.10",
            "https://mixing-alex-postal-hitting.trycloudflare.com",
            "https://TRYCLOUDFLARE.com.evil.trycloudflare.com.",
            "http://my-laptop:8787",
            "http://beatmint.local",
            "http://test.local",
            "not a url",
            "",
        ] {
            assert!(is_temporary_url(url), "{url}");
        }
        for url in [
            "https://beatmint.example.com",
            "https://beatmint.party",
            "https://play.beatmint.party",
            "https://play.beatmint.xyz/",
            "http://43.156.10.20:8787",
            "https://trycloudflare.com.example.org",
            "https://43-156-10-20.sslip.io",
        ] {
            assert!(!is_temporary_url(url), "{url}");
        }
    }

    #[test]
    fn kub_chains_default_to_legacy_transactions() {
        assert_eq!(default_tx_type(25925), "legacy");
        assert_eq!(default_tx_type(96), "legacy");
        assert_eq!(default_tx_type(31337), "auto");
    }
}
