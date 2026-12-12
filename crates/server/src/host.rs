//! The host's passcode: who may use the host screen and the things only it can do (make a
//! level for the room at the server's cost, mint it with the server's key).
//!
//! Players never need it: joining from the QR code, paying and playing are not behind it.

use alloy_primitives::keccak256;
use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Wrong passcodes one address may send within `WINDOW` before it is shut out.
pub const MAX_FAILURES: usize = 5;
pub const WINDOW: Duration = Duration::from_secs(60);
/// How long an address stays shut out. Short: the host may be the one who mistyped.
pub const BLOCK: Duration = Duration::from_secs(60);

#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    /// HOST_PASSCODE is not set: the host screen is closed to everyone.
    Off,
    Wrong,
    /// Too many wrong passcodes from this address; seconds until it may try again.
    Blocked(u64),
}

#[derive(Default)]
struct Attempts {
    failures: Vec<Instant>,
    blocked_until: Option<Instant>,
}

pub struct HostGate {
    passcode: Option<String>,
    attempts: Mutex<HashMap<IpAddr, Attempts>>,
}

/// True when the two are the same, in time that does not depend on where they differ or on
/// their lengths: both are hashed first and every byte of the hashes is compared.
pub fn same_secret(given: &str, expected: &str) -> bool {
    let (a, b) = (keccak256(given.as_bytes()), keccak256(expected.as_bytes()));
    a.iter()
        .zip(b.iter())
        .fold(0u8, |diff, (x, y)| diff | (x ^ y))
        == 0
}

impl HostGate {
    /// `passcode` from HOST_PASSCODE; empty counts as not set.
    pub fn new(passcode: Option<String>) -> HostGate {
        HostGate {
            passcode: passcode
                .map(|code| code.trim().to_string())
                .filter(|code| !code.is_empty()),
            attempts: Mutex::new(HashMap::new()),
        }
    }

    pub fn is_on(&self) -> bool {
        self.passcode.is_some()
    }

    /// Fewer than eight characters can be guessed over a long evening, even five a minute.
    pub fn is_short(&self) -> bool {
        self.passcode
            .as_ref()
            .is_some_and(|code| code.chars().count() < 8)
    }

    /// Lets a request through when `given` is the passcode. A shut-out address is refused
    /// whatever it sends, so guessing cannot go on during the block.
    pub fn check(&self, from: IpAddr, given: Option<&str>, now: Instant) -> Result<(), Refusal> {
        let Some(expected) = &self.passcode else {
            return Err(Refusal::Off);
        };
        let mut attempts = self.attempts.lock().expect("not poisoned");
        // Addresses that have had a quiet minute are forgotten, so the table stays small.
        attempts.retain(|_, entry| {
            entry.blocked_until.is_some_and(|until| until > now)
                || entry
                    .failures
                    .iter()
                    .any(|at| now.duration_since(*at) < WINDOW)
        });
        let entry = attempts.entry(from).or_default();
        if let Some(until) = entry.blocked_until {
            if until > now {
                return Err(Refusal::Blocked(until.duration_since(now).as_secs().max(1)));
            }
            entry.blocked_until = None;
        }
        if given.is_some_and(|given| same_secret(given, expected)) {
            entry.failures.clear();
            return Ok(());
        }
        entry.failures.retain(|at| now.duration_since(*at) < WINDOW);
        entry.failures.push(now);
        if entry.failures.len() > MAX_FAILURES {
            entry.failures.clear();
            entry.blocked_until = Some(now + BLOCK);
            return Err(Refusal::Blocked(BLOCK.as_secs()));
        }
        Err(Refusal::Wrong)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(last: u8) -> IpAddr {
        IpAddr::from([203, 0, 113, last])
    }

    #[test]
    fn secrets_are_compared_whole() {
        assert!(same_secret("open sesame", "open sesame"));
        for wrong in ["", "open sesam", "open sesame ", "Open sesame", "x"] {
            assert!(!same_secret(wrong, "open sesame"), "{wrong:?}");
        }
    }

    #[test]
    fn without_a_passcode_the_gate_is_shut_for_everyone() {
        for unset in [None, Some(String::new()), Some("  ".to_string())] {
            let gate = HostGate::new(unset);
            assert!(!gate.is_on());
            assert_eq!(
                gate.check(ip(1), Some(""), Instant::now()),
                Err(Refusal::Off)
            );
            assert_eq!(gate.check(ip(1), None, Instant::now()), Err(Refusal::Off));
        }
    }

    #[test]
    fn the_sixth_wrong_passcode_in_a_minute_shuts_that_address_out_for_a_while() {
        let gate = HostGate::new(Some("correct horse".into()));
        let start = Instant::now();
        for second in 0..5 {
            let at = start + Duration::from_secs(second);
            assert_eq!(gate.check(ip(1), Some("guess"), at), Err(Refusal::Wrong));
        }
        let sixth = start + Duration::from_secs(5);
        assert_eq!(
            gate.check(ip(1), Some("guess"), sixth),
            Err(Refusal::Blocked(60))
        );
        // Shut out means shut out: the right passcode does not help until the block ends.
        let during = start + Duration::from_secs(30);
        assert!(matches!(
            gate.check(ip(1), Some("correct horse"), during),
            Err(Refusal::Blocked(_))
        ));
        // Someone else is not affected.
        assert_eq!(gate.check(ip(2), Some("correct horse"), during), Ok(()));
        let after = sixth + BLOCK + Duration::from_secs(1);
        assert_eq!(gate.check(ip(1), Some("correct horse"), after), Ok(()));
    }

    #[test]
    fn slow_mistakes_and_a_right_answer_do_not_add_up_to_a_block() {
        let gate = HostGate::new(Some("correct horse".into()));
        let start = Instant::now();
        // Five wrong, then right: the count starts again.
        for _ in 0..5 {
            assert_eq!(gate.check(ip(1), Some("no"), start), Err(Refusal::Wrong));
        }
        assert_eq!(gate.check(ip(1), Some("correct horse"), start), Ok(()));
        for _ in 0..5 {
            assert_eq!(gate.check(ip(1), None, start), Err(Refusal::Wrong));
        }
        // One wrong passcode every 15 seconds is never six within a minute.
        let gate = HostGate::new(Some("correct horse".into()));
        for step in 0..20 {
            let at = start + Duration::from_secs(step * 15);
            assert_eq!(
                gate.check(ip(3), Some("no"), at),
                Err(Refusal::Wrong),
                "step {step}"
            );
        }
    }

    #[test]
    fn a_short_passcode_is_noticed() {
        assert!(HostGate::new(Some("1234".into())).is_short());
        assert!(!HostGate::new(Some("12345678".into())).is_short());
        assert!(!HostGate::new(None).is_short());
    }
}
