use beatmint_server::chain::Chain;
use beatmint_server::config::Config;
use beatmint_server::relayer::Relayer;
use beatmint_server::signer::ScoreSigner;
use beatmint_server::store::Store;
use beatmint_server::{AppState, app};
use std::sync::Arc;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let config = Config::from_env()?;
    let signer = match std::env::var("SCORE_SIGNER_PRIVATE_KEY") {
        Ok(key) if !key.trim().is_empty() => Some(ScoreSigner::from_hex(&key)?),
        _ => None,
    };
    match (&config.chain, &signer) {
        (Some(chain), Some(signer)) => println!(
            "chain {} via {} · vault {} · score signer {}",
            chain.chain_id,
            chain.rpc_url,
            chain.vault,
            signer.address()
        ),
        _ => println!(
            "score signing is off: set the contract addresses and SCORE_SIGNER_PRIVATE_KEY to enable it"
        ),
    }
    let relayer = match (std::env::var("RELAYER_PRIVATE_KEY"), &config.chain) {
        (Ok(key), Some(chain)) if !key.trim().is_empty() => Some(Relayer::new(
            &key,
            chain.clone(),
            config.relayer_max_tx_per_minute,
            config.relayer_max_tx_per_minute_total,
            config.relayer_low_balance_wei,
        )?),
        _ => None,
    };
    match &relayer {
        Some(relayer) => {
            println!("guest play is on · relayer {}", relayer.address());
            if relayer.sponsored() {
                // Mainnet: the relayer pays the play fees. Nothing is sent from here; what
                // is missing is only reported.
                match relayer.sponsor().await {
                    Ok(sponsor) => {
                        let usdt = |units: alloy_primitives::U256| {
                            alloy_primitives::utils::format_units(units, 6)
                                .unwrap_or_else(|_| units.to_string())
                        };
                        let allowance =
                            match sponsor.allowance > alloy_primitives::U256::from(u64::MAX) {
                                true => "unlimited".to_string(),
                                false => format!("{} USDT", usdt(sponsor.allowance)),
                            };
                        println!(
                            "relayer pays the play fee ({} USDT a play) · it holds {} USDT · the vault may take {allowance}",
                            usdt(sponsor.fee),
                            usdt(sponsor.balance),
                        );
                        if sponsor.vault_relayer != relayer.address() {
                            println!(
                                "WARNING: the vault accepts playFor from {}, not from this relayer: guests cannot play until the vault's owner calls setRelayer({})",
                                sponsor.vault_relayer,
                                relayer.address()
                            );
                        }
                        if sponsor.allowance < sponsor.fee {
                            println!(
                                "WARNING: the vault is not approved to take the relayer's USDT: guests cannot play. Run once: just mainnet-approve"
                            );
                        }
                        if sponsor.balance
                            < alloy_primitives::U256::from(beatmint_server::relayer::LOW_USDT)
                        {
                            println!(
                                "WARNING: the relayer holds less than 0.01 USDT: run just mainnet-swap (relayer {})",
                                relayer.address()
                            );
                        }
                    }
                    Err(error) => println!(
                        "WARNING: the relayer's USDT could not be read ({error}); check with: just mainnet-approve"
                    ),
                }
            }
        }
        None => println!("guest play is off: set RELAYER_PRIVATE_KEY to enable it"),
    }
    // Levels made from the host screen are minted by the server, so the host needs no wallet
    // in the browser. A key of its own if there is one, else the deployer's.
    let set = |name: &str| {
        std::env::var(name)
            .ok()
            .filter(|key| !key.trim().is_empty())
    };
    let minter_key = ["CREATOR_PRIVATE_KEY", "DEPLOYER_PRIVATE_KEY"]
        .into_iter()
        .find_map(|name| set(name).map(|key| (name, key)));
    let minter = match (minter_key, &config.chain) {
        (Some((name, key)), Some(chain)) => Some((
            name,
            Relayer::named(
                name,
                &key,
                chain.clone(),
                usize::MAX,
                usize::MAX,
                config.relayer_low_balance_wei,
            )?,
        )),
        _ => None,
    };
    let host = beatmint_server::host::HostGate::new(std::env::var("HOST_PASSCODE").ok());
    match (host.is_on(), &minter) {
        (false, _) => {
            println!("WARNING: the host screen is closed: set HOST_PASSCODE in .env to open /host")
        }
        (true, Some((name, minter))) => println!(
            "host screen is on (passcode set) · levels are minted by {} ({name})",
            minter.address()
        ),
        (true, None) => println!(
            "host screen is on (passcode set) · no key to mint with: the host mints from a wallet"
        ),
    }
    if host.is_short() {
        println!("WARNING: HOST_PASSCODE is shorter than 8 characters");
    }
    // The same wallet sending from two places would trip over its own nonces.
    let minter = match (minter, &relayer) {
        (Some((name, minter)), Some(relayer)) if minter.address() == relayer.address() => {
            println!(
                "WARNING: {name} and RELAYER_PRIVATE_KEY are the same wallet: the server will not mint for the host"
            );
            None
        }
        (minter, _) => minter.map(|(_, minter)| minter),
    };
    let providers = beatmint_server::providers::Providers::from_env();
    let providers = (providers.can_plan() && providers.can_compose()).then_some(providers);
    match (config.mock_ai, &providers) {
        (true, _) => println!("songs come from the built-in mock (MOCK_AI=1)"),
        (false, Some(p)) => println!(
            "songs are made by {} and ElevenLabs {} (at most {} ElevenLabs requests at a time)",
            p.llm_order(),
            p.music_model,
            p.elevenlabs_at_once()
        ),
        (false, None) => println!(
            "song generation is off: set OPENROUTER_API_KEY, GEMINI_API_KEY or ANTHROPIC_API_KEY, and ELEVENLABS_API_KEY, or MOCK_AI=1"
        ),
    }
    if config.public_create {
        println!(
            "players may make levels: one new song per player every {} s, {} an hour for everyone (PUBLIC_SONG_COOLDOWN_SECS, PUBLIC_SONGS_PER_HOUR); the host screen is not limited",
            config.public_song_cooldown_secs, config.public_songs_per_hour
        );
    } else {
        println!("players cannot make levels (PUBLIC_CREATE=0): only the host screen does");
    }
    println!(
        "levels stored for players: {} new an hour per address, until the levels take {} MB (PUBLIC_LEVELS_PER_HOUR, PUBLIC_LEVELS_MAX_MB); the host screen is not limited",
        config.public_levels_per_hour, config.public_levels_max_mb
    );
    let tiers = beatmint_server::raid::tiers_from_env()?;
    if config.boss_mode {
        println!("boss mode is on (the default; BOSS_MODE=0 switches it off)");
        println!(
            "boss rush: {tiers} forms, one per round on chain, then the first again (BOSS_TIERS, 1 to 3)"
        );
    } else {
        println!("boss mode is off (BOSS_MODE=0)");
    }
    // The cross-chain mirror. Whatever is wrong with it, the server starts and KUB works.
    let solana = match beatmint_server::solana::SolanaMirror::from_env(&config.data_dir) {
        Ok(Some(mirror)) => {
            println!(
                "solana mirror is on (SOLANA_MIRROR=1): mints and closed rounds are also written to Solana devnet as memos by {} via {}",
                mirror.address(),
                mirror.rpc_url()
            );
            Some(Arc::new(mirror))
        }
        Ok(None) => {
            println!("solana mirror is off (SOLANA_MIRROR=1 turns it on)");
            None
        }
        Err(e) => {
            println!("WARNING: the solana mirror stays off: {e}");
            None
        }
    };
    let port = config.port;
    let state = Arc::new(AppState {
        store: Store::new(config.data_dir.clone()),
        chain: config.chain.clone().map(Chain::rpc),
        signer,
        relayer,
        providers,
        announcer: Default::default(),
        raids: beatmint_server::raid::Raids::new(
            beatmint_server::raid::party_size_from_env()?,
            tiers,
            Some(config.data_dir.join("raids")),
        ),
        host,
        minter,
        minted: Default::default(),
        song_limits: beatmint_server::song_limits::SongLimits::new(
            config.public_song_cooldown_secs,
            config.public_songs_per_hour,
        ),
        level_limits: beatmint_server::level_limits::LevelLimits::new(
            config.public_levels_per_hour,
            config.public_levels_max_mb.saturating_mul(1024 * 1024),
        ),
        config,
        scoring: tokio::sync::Mutex::new(()),
        solana,
    });
    let listener = tokio::net::TcpListener::bind(("0.0.0.0", port)).await?;
    println!("beatmint-server listening on http://localhost:{port}");
    let service = app(state).into_make_service_with_connect_info::<std::net::SocketAddr>();
    axum::serve(listener, service).await?;
    Ok(())
}
