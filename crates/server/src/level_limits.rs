//! How many new levels players may store on this server.
//!
//! Anyone may upload a level: a beatmap and its song, up to 30 MB each time. So that no one
//! fills the disk, each network address may add a few new levels an hour, and once `levels/`
//! holds the most it may, only the host adds more. The host screen is not counted.
//!
//! Sending a level that is already stored adds nothing and is never counted.
//!
//! Everyone in one room may share one address (the venue's Wi-Fi), so the hourly number
//! defaults to the songs players may make in an hour: a level made from a prompt needs a new
//! song, which is limited already, so only levels made from a player's own file can reach it.

use std::collections::{HashMap, VecDeque};
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// PUBLIC_LEVELS_PER_HOUR when it is not set: new levels one address may add in an hour.
pub const DEFAULT_PER_HOUR: usize = crate::song_limits::DEFAULT_PER_HOUR;
/// PUBLIC_LEVELS_MAX_MB when it is not set: what `levels/` may hold before only the host
/// adds more. At 30 MB a song at most, that is still some seventy levels.
pub const DEFAULT_MAX_MB: u64 = 2048;
const HOUR: Duration = Duration::from_secs(3600);

pub struct LevelLimits {
    per_hour: usize,
    max_bytes: u64,
    /// When each address added each of its levels of the last hour, oldest first.
    added: Mutex<HashMap<IpAddr, VecDeque<Instant>>>,
}

impl LevelLimits {
    /// `per_hour` 0 means players add no levels at all.
    pub fn new(per_hour: usize, max_bytes: u64) -> LevelLimits {
        LevelLimits {
            per_hour,
            max_bytes,
            added: Mutex::default(),
        }
    }

    pub fn per_hour(&self) -> usize {
        self.per_hour
    }

    /// The most `levels/` may hold, in bytes, before players are refused.
    pub fn max_bytes(&self) -> u64 {
        self.max_bytes
    }

    /// Counts one new level against `ip`. Refused, with the seconds until a place is free,
    /// when the address has added `per_hour` levels in the last hour. A refusal counts nothing.
    pub fn admit(&self, ip: IpAddr, now: Instant) -> Result<(), u64> {
        let mut added = self.added.lock().expect("not poisoned");
        // Whatever is too old to matter is forgotten, so the table stays small.
        added.retain(|_, times| {
            while times
                .front()
                .is_some_and(|at| now.saturating_duration_since(*at) >= HOUR)
            {
                times.pop_front();
            }
            !times.is_empty()
        });
        let times = added.entry(ip).or_default();
        if times.len() >= self.per_hour {
            let free_at = times.front().map_or(now + HOUR, |at| *at + HOUR);
            return Err(crate::song_limits::seconds_left(free_at, now));
        }
        times.push_back(now);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALICE: IpAddr = IpAddr::V4(std::net::Ipv4Addr::new(10, 0, 0, 1));
    const BOB: IpAddr = IpAddr::V4(std::net::Ipv4Addr::new(10, 0, 0, 2));

    #[test]
    fn an_address_adds_its_hours_levels_and_then_waits_for_the_oldest_to_age() {
        let limits = LevelLimits::new(2, 0);
        let start = Instant::now();
        assert_eq!(limits.admit(ALICE, start), Ok(()));
        assert_eq!(
            limits.admit(ALICE, start + Duration::from_secs(600)),
            Ok(())
        );
        assert_eq!(
            limits.admit(ALICE, start + Duration::from_secs(1200)),
            Err(2400)
        );
        // Another address is not held up, and a refusal took no place.
        assert_eq!(limits.admit(BOB, start + Duration::from_secs(1200)), Ok(()));
        assert_eq!(limits.admit(ALICE, start + HOUR), Ok(()));
        assert_eq!(
            limits.admit(ALICE, start + HOUR + Duration::from_secs(1)),
            Err(599)
        );
    }

    #[test]
    fn none_at_all_when_the_number_is_zero() {
        let limits = LevelLimits::new(0, 0);
        assert_eq!(limits.admit(ALICE, Instant::now()), Err(3600));
    }
}
