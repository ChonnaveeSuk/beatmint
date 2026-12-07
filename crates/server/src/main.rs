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
        Some(relayer) => println!("guest play is on · relayer {}", relayer.address()),
        None => println!("guest play is off: set RELAYER_PRIVATE_KEY to enable it"),
    }
    let providers = beatmint_server::providers::Providers::from_env();
    let providers = (providers.can_plan() && providers.can_compose()).then_some(providers);
    match (config.mock_ai, &providers) {
        (true, _) => println!("songs come from the built-in mock (MOCK_AI=1)"),
        (false, Some(p)) => println!(
            "songs are made by {} and ElevenLabs {}",
            p.plan_model, p.music_model
        ),
        (false, None) => println!(
            "song generation is off: set ANTHROPIC_API_KEY and ELEVENLABS_API_KEY, or MOCK_AI=1"
        ),
    }
    if config.boss_mode {
        println!("boss mode is on (BOSS_MODE=1)");
    }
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
            Some(config.data_dir.join("raids")),
        ),
        config,
        scoring: tokio::sync::Mutex::new(()),
    });
    let listener = tokio::net::TcpListener::bind(("0.0.0.0", port)).await?;
    println!("beatmint-server listening on http://localhost:{port}");
    axum::serve(listener, app(state)).await?;
    Ok(())
}
