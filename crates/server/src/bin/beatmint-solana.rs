//! The Solana devnet wallet of the cross-chain mirror, from the command line:
//!
//!   beatmint-solana keygen    make the keypair if there is none, show its address, ask the
//!                             devnet faucet for 1 SOL
//!   beatmint-solana balance   the address and what it holds
//!   beatmint-solana smoke     send one test memo to devnet and print its link
//!
//! Only ever the public key is printed. The file is `data/solana-devnet.json` unless
//! SOLANA_KEYPAIR names another; the RPC is devnet's unless SOLANA_RPC_URL names another
//! (which must still be devnet: any other cluster is refused).

use beatmint_server::solana::{DEFAULT_KEYPAIR, DEVNET_RPC, EXPLORER_URL, Keypair, SolanaMirror};
use std::path::PathBuf;
use std::process::ExitCode;

const LAMPORTS_PER_SOL: u64 = 1_000_000_000;

fn var(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

fn sol(lamports: u64) -> String {
    format!("{:.4} SOL", lamports as f64 / LAMPORTS_PER_SOL as f64)
}

async fn run(command: &str) -> Result<(), String> {
    let path = PathBuf::from(var("SOLANA_KEYPAIR").unwrap_or_else(|| DEFAULT_KEYPAIR.into()));
    let rpc = var("SOLANA_RPC_URL").unwrap_or_else(|| DEVNET_RPC.into());
    if command == "keygen" && !path.exists() {
        Keypair::generate()?.save_new(&path)?;
        println!(
            "made a new keypair in {} (git-ignored; never commit or share it)",
            path.display()
        );
    } else if command == "keygen" {
        println!("{} is already there: kept as it is", path.display());
    }
    let mirror = SolanaMirror::new(Keypair::from_file(&path)?, rpc, None);
    println!("public key: {}", mirror.address());
    match command {
        "keygen" => {
            println!("asking the devnet faucet for 1 SOL…");
            match mirror.airdrop(LAMPORTS_PER_SOL).await {
                Ok(signature) => {
                    println!("airdrop arrived: {EXPLORER_URL}/tx/{signature}?cluster=devnet")
                }
                // The public faucet is often rate-limited; the key is still good.
                Err(e) => println!(
                    "the airdrop did not work ({e}). Try again later, or paste the public key at https://faucet.solana.com (devnet)"
                ),
            }
            println!("balance: {}", sol(mirror.balance().await?));
        }
        "balance" => println!("balance: {}", sol(mirror.balance().await?)),
        "smoke" => {
            let memo = r#"{"app":"beatmint","event":"test","note":"just solana-smoke"}"#;
            let signature = mirror.send_memo(memo).await?;
            println!("memo is on devnet: {EXPLORER_URL}/tx/{signature}?cluster=devnet");
            println!("balance: {}", sol(mirror.balance().await?));
        }
        _ => return Err("usage: beatmint-solana keygen | balance | smoke".into()),
    }
    Ok(())
}

#[tokio::main]
async fn main() -> ExitCode {
    let command = std::env::args().nth(1).unwrap_or_default();
    match run(&command).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("{e}");
            ExitCode::FAILURE
        }
    }
}
