//! EIP-712 score signatures, matching `ArcadeVault.hashScore`.

use alloy_primitives::{Address, B256, Signature, U256, keccak256};
use alloy_signer::SignerSync;
use alloy_signer_local::PrivateKeySigner;
use alloy_sol_types::{SolStruct, eip712_domain, sol};
use beatmint_engine::InputEvent;

sol! {
    struct Score {
        uint256 playId;
        address player;
        uint256 levelId;
        uint256 score;
        uint256 deadline;
    }

    /// Signed by the player to ask for a score. Never sent to the chain.
    struct ScoreClaim {
        uint256 playId;
        uint256 levelId;
        bytes32 logHash;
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

/// keccak256 over the presses, each packed as a big-endian i32 time and one byte of lane.
pub fn log_hash(log: &[InputEvent]) -> B256 {
    let mut bytes = Vec::with_capacity(log.len() * 5);
    for event in log {
        bytes.extend_from_slice(&event.t_ms.to_be_bytes());
        bytes.push(event.lane);
    }
    keccak256(bytes)
}

/// What a player signs to have one run of one paid play scored.
pub fn claim_digest(
    play_id: u64,
    level_id: u64,
    log_hash: B256,
    chain_id: u64,
    vault: Address,
) -> B256 {
    let domain = eip712_domain! {
        name: "BeatMint",
        version: "1",
        chain_id: chain_id,
        verifying_contract: vault,
    };
    ScoreClaim {
        playId: U256::from(play_id),
        levelId: U256::from(level_id),
        logHash: log_hash,
    }
    .eip712_signing_hash(&domain)
}

/// The address that made `signature` (0x-prefixed, 65 bytes) over `digest`, if it is well formed.
pub fn recover(signature: &str, digest: &B256) -> Option<Address> {
    let raw = alloy_primitives::hex::decode(signature).ok()?;
    if raw.len() != 65 {
        return None;
    }
    Signature::from_raw(&raw)
        .ok()?
        .recover_address_from_prehash(digest)
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The same vector is checked in the browser's `claim.test.ts`.
    #[test]
    fn score_claims_hash_and_recover_like_the_browser() {
        let log = [
            InputEvent {
                t_ms: -120,
                lane: 0,
            },
            InputEvent {
                t_ms: 1000,
                lane: 3,
            },
            InputEvent {
                t_ms: 65536,
                lane: 2,
            },
        ];
        let hash = log_hash(&log);
        assert_eq!(
            hash,
            b256!("0x452bb5c9c798ca7781eb8b60cd98702e6b0764a887f1f50110626a6df142f605")
        );
        let vault = address!("0x9fE46736679d2D9a65F0992F2272dE9f3c7fa6e0");
        let digest = claim_digest(7, 3, hash, 31337, vault);
        assert_eq!(
            digest,
            b256!("0x85196aef5febc731ca4ae9c0c73adb03eabe4dfcace80772852053be708369a5")
        );
        let signature = "0x55bc01dc50164bec6c394198355370ef3d08608e3b02ff40d8b09967c833be5e6172d71d5d1d0d6d40e2f2257632276a2005ecf36b1261c076802c494dbaa09a1c";
        assert_eq!(
            recover(signature, &digest),
            Some(address!("0x3942a6666Eb8B02566e067215506eF9de59a0bbF"))
        );
        // Any other play, level or log is a different message: the signer no longer matches.
        for other in [
            claim_digest(8, 3, hash, 31337, vault),
            claim_digest(7, 4, hash, 31337, vault),
            claim_digest(7, 3, log_hash(&log[..2]), 31337, vault),
            claim_digest(7, 3, hash, 25925, vault),
        ] {
            assert_ne!(recover(signature, &other), recover(signature, &digest));
        }
        assert_eq!(recover("0x1234", &digest), None);
        assert_eq!(recover("not hex", &digest), None);
        assert_eq!(recover("", &digest), None);
    }

    #[test]
    fn an_empty_log_still_has_a_hash() {
        assert_eq!(log_hash(&[]), keccak256([]));
    }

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
