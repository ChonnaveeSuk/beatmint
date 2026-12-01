use beatmint_server::chain::Chain;
use beatmint_server::config::Config;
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
    let port = config.port;
    let state = Arc::new(AppState {
        store: Store::new(config.data_dir.clone()),
        chain: config.chain.clone().map(Chain::rpc),
        signer,
        config,
        scoring: tokio::sync::Mutex::new(()),
    });
    let listener = tokio::net::TcpListener::bind(("0.0.0.0", port)).await?;
    println!("beatmint-server listening on http://localhost:{port}");
    axum::serve(listener, app(state)).await?;
    Ok(())
}
