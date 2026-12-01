//! EIP-712 score signatures, matching `ArcadeVault.hashScore`.

use alloy_primitives::{Address, B256, U256};
use alloy_signer::SignerSync;
use alloy_signer_local::PrivateKeySigner;
use alloy_sol_types::{SolStruct, eip712_domain, sol};

sol! {
    struct Score {
        uint256 playId;
        address player;
        uint256 levelId;
        uint256 score;
        uint256 deadline;
    }
}

pub struct ScoreSigner {
    key: PrivateKeySigner,
}

#[derive(Clone, Copy, Debug)]
pub struct ScoreTicket {
    pub play_id: u64,
    pub player: Address,
    pub level_id: u64,
    pub score: u64,
    pub deadline: u64,
}

impl ScoreSigner {
    /// `key` is a 32-byte hex private key, with or without 0x. The error never echoes it.
    pub fn from_hex(key: &str) -> Result<ScoreSigner, String> {
        key.trim()
            .parse::<PrivateKeySigner>()
            .map(|key| ScoreSigner { key })
            .map_err(|_| "SCORE_SIGNER_PRIVATE_KEY is not a valid private key".to_string())
    }

    pub fn address(&self) -> Address {
        self.key.address()
    }

    /// 65 bytes r ‖ s ‖ v with v = 27 or 28, as OpenZeppelin's ECDSA expects.
    pub fn sign(
        &self,
        ticket: &ScoreTicket,
        chain_id: u64,
        vault: Address,
    ) -> Result<[u8; 65], String> {
        self.key
            .sign_hash_sync(&digest(ticket, chain_id, vault))
            .map(|signature| signature.as_bytes())
            .map_err(|e| format!("signing failed: {e}"))
    }
}

pub fn digest(ticket: &ScoreTicket, chain_id: u64, vault: Address) -> B256 {
    let domain = eip712_domain! {
        name: "BeatMint",
        version: "1",
        chain_id: chain_id,
        verifying_contract: vault,
    };
    Score {
        playId: U256::from(ticket.play_id),
        player: ticket.player,
        levelId: U256::from(ticket.level_id),
        score: U256::from(ticket.score),
        deadline: U256::from(ticket.deadline),
    }
    .eip712_signing_hash(&domain)
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy_primitives::{address, b256};

    /// Anvil's first well-known test key. Public; never holds real funds.
    const TEST_KEY: &str = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

    fn ticket() -> ScoreTicket {
        ScoreTicket {
            play_id: 7,
            player: address!("0x70997970C51812dc3A010C7d01b50e0d17dc79C8"),
            level_id: 3,
            score: 182_750,
            deadline: 1_800_000_000,
        }
    }

    /// The same vector is asserted against the contract in
    /// contracts/test/ArcadeVault.t.sol (`test_HashScore_MatchesServerVector`).
    #[test]
    fn digest_matches_the_contract() {
        let vault = address!("0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0");
        assert_eq!(
            digest(&ticket(), 25925, vault),
            b256!("0xa91e5333427aa0015ebde5f63486a84c9910dcb1cd9370b996201caec1bb15e3")
        );
    }

    #[test]
    fn signature_recovers_to_the_signer_and_has_legacy_v() {
        let signer = ScoreSigner::from_hex(TEST_KEY).unwrap();
        let vault = address!("0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0");
        let bytes = signer.sign(&ticket(), 25925, vault).unwrap();
        assert!(bytes[64] == 27 || bytes[64] == 28);
        let signature = alloy_primitives::Signature::from_raw(&bytes).unwrap();
        let recovered = signature
            .recover_address_from_prehash(&digest(&ticket(), 25925, vault))
            .unwrap();
        assert_eq!(recovered, signer.address());
        assert_eq!(
            signer.address(),
            address!("0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266")
        );
    }

    #[test]
    fn any_changed_field_changes_the_digest() {
        let vault = address!("0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0");
        let base = digest(&ticket(), 25925, vault);
        let mut other = ticket();
        other.score += 1;
        assert_ne!(digest(&other, 25925, vault), base);
        let mut other = ticket();
        other.play_id += 1;
        assert_ne!(digest(&other, 25925, vault), base);
        assert_ne!(digest(&ticket(), 96, vault), base);
        assert_ne!(digest(&ticket(), 25925, Address::ZERO), base);
    }

    #[test]
    fn bad_key_error_does_not_leak_the_input() {
        let Err(error) = ScoreSigner::from_hex("not-a-key-SECRET") else {
            panic!("accepted a bad key")
        };
        assert!(!error.contains("SECRET"));
    }
}
