//! How many songs players may have made at the server's cost.
//!
//! Anyone may make a level from the home screen: that is the game. Each new song costs
//! ElevenLabs credits, so the open route has ceilings: one song per player every few minutes
//! (counted per network address and per guest wallet) and a total per hour for everyone.
//! The host screen is not counted here; it is behind the host's passcode.
//!
//! A song that already exists costs nothing and is never counted: the caller only asks for
//! a place when a new one has to be made.

use alloy_primitives::Address;
use std::collections::{HashMap, VecDeque};
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// PUBLIC_SONG_COOLDOWN_SECS when it is not set: one song per player every three minutes.
pub const DEFAULT_COOLDOWN_SECS: u64 = 180;
/// PUBLIC_SONGS_PER_HOUR when it is not set.
pub const DEFAULT_PER_HOUR: usize = 20;
const HOUR: Duration = Duration::from_secs(3600);

#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    /// This player made a song a moment ago; seconds until they may make the next.
    Cooldown(u64),
    /// Everyone together has used this hour's songs; seconds until one is free again.
    Full(u64),
}

/// A place that was given: who it was counted against, so it can be handed back.
#[derive(Clone, Copy, Debug)]
pub struct Place {
    ip: IpAddr,
    player: Option<Address>,
    at: Instant,
}

#[derive(Default)]
struct Counted {
    by_ip: HashMap<IpAddr, Instant>,
    by_player: HashMap<Address, Instant>,
    /// When each song of the last hour was started, oldest first.
    recent: VecDeque<Instant>,
}

pub struct SongLimits {
    cooldown: Duration,
    per_hour: usize,
    counted: Mutex<Counted>,
}

/// Whole seconds left of a wait, never 0: "try again in 0 seconds" would be a lie.
pub(crate) fn seconds_left(until: Instant, now: Instant) -> u64 {
    let left = until.saturating_duration_since(now);
    (left.as_secs() + u64::from(left.subsec_nanos() > 0)).max(1)
}

impl SongLimits {
    /// `cooldown_secs` 0 means no wait between a player's songs; `per_hour` 0 means no
    /// songs at all from players.
    pub fn new(cooldown_secs: u64, per_hour: usize) -> SongLimits {
        SongLimits {
            cooldown: Duration::from_secs(cooldown_secs),
            per_hour,
            counted: Mutex::default(),
        }
    }

    pub fn cooldown_secs(&self) -> u64 {
        self.cooldown.as_secs()
    }

    pub fn per_hour(&self) -> usize {
        self.per_hour
    }

    /// Counts one new song against `ip` and, when the browser named one, the guest wallet
    /// `player`. Refused while either made a song less than the cooldown ago, or when the
    /// hour is full. A refusal counts nothing.
    pub fn admit(
        &self,
        ip: IpAddr,
        player: Option<Address>,
        now: Instant,
    ) -> Result<Place, Refusal> {
        let mut counted = self.counted.lock().expect("not poisoned");
        // Whatever is too old to matter is forgotten, so the tables stay small.
        let cooldown = self.cooldown;
        let fresh = |at: &mut Instant| now.saturating_duration_since(*at) < cooldown;
        counted.by_ip.retain(|_, at| fresh(at));
        counted.by_player.retain(|_, at| fresh(at));
        while counted
            .recent
            .front()
            .is_some_and(|at| now.saturating_duration_since(*at) >= HOUR)
        {
            counted.recent.pop_front();
        }

        let last = [
            counted.by_ip.get(&ip),
            player.and_then(|player| counted.by_player.get(&player)),
        ]
        .into_iter()
        .flatten()
        .max()
        .copied();
        if let Some(last) = last {
            return Err(Refusal::Cooldown(seconds_left(last + cooldown, now)));
        }
        if counted.recent.len() >= self.per_hour {
            let free_at = counted.recent.front().map_or(now + HOUR, |at| *at + HOUR);
            return Err(Refusal::Full(seconds_left(free_at, now)));
        }
        counted.by_ip.insert(ip, now);
        if let Some(player) = player {
            counted.by_player.insert(player, now);
        }
        counted.recent.push_back(now);
        Ok(Place {
            ip,
            player,
            at: now,
        })
    }

    /// The song for `place` could not be made: the player may try again at once. The hour's
    /// count keeps it, so a service that keeps failing is not asked without end.
    pub fn forgive(&self, place: Place) {
        let mut counted = self.counted.lock().expect("not poisoned");
        if counted.by_ip.get(&place.ip) == Some(&place.at) {
            counted.by_ip.remove(&place.ip);
        }
        if let Some(player) = place.player
            && counted.by_player.get(&player) == Some(&place.at)
        {
            counted.by_player.remove(&player);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy_primitives::address;

    const ALICE: Address = address!("0x3942a6666Eb8B02566e067215506eF9de59a0bbF");
    const BOB: Address = address!("0x0376AAc07Ad725E01357B1725B5ceC61aE10473c");

    fn ip(last: u8) -> IpAddr {
        IpAddr::from([203, 0, 113, last])
    }

    #[test]
    fn one_player_waits_out_the_cooldown_and_is_told_how_long() {
        let limits = SongLimits::new(180, 20);
        let start = Instant::now();
        assert!(limits.admit(ip(1), None, start).is_ok());
        assert_eq!(
            limits
                .admit(ip(1), None, start + Duration::from_secs(1))
                .err(),
            Some(Refusal::Cooldown(179))
        );
        assert_eq!(
            limits
                .admit(ip(1), None, start + Duration::from_millis(179_500))
                .err(),
            Some(Refusal::Cooldown(1)),
            "half a second left is shown as 1, never 0"
        );
        assert!(
            limits
                .admit(ip(1), None, start + Duration::from_secs(180))
                .is_ok()
        );
    }

    #[test]
    fn a_guest_wallet_is_counted_wherever_it_asks_from_and_so_is_an_address() {
        let limits = SongLimits::new(180, 20);
        let start = Instant::now();
        let soon = start + Duration::from_secs(10);
        assert!(limits.admit(ip(1), Some(ALICE), start).is_ok());
        // The same wallet from another network, and another wallet from the same network.
        assert_eq!(
            limits.admit(ip(2), Some(ALICE), soon).err(),
            Some(Refusal::Cooldown(170))
        );
        assert_eq!(
            limits.admit(ip(1), Some(BOB), soon).err(),
            Some(Refusal::Cooldown(170))
        );
        // A refusal counted nothing: someone else on another network is let in.
        assert!(limits.admit(ip(2), Some(BOB), soon).is_ok());
    }

    #[test]
    fn everyone_together_gets_the_hours_songs_and_the_oldest_frees_a_place() {
        let limits = SongLimits::new(180, 3);
        let start = Instant::now();
        for n in 0..3u8 {
            let at = start + Duration::from_secs(u64::from(n) * 60);
            assert!(limits.admit(ip(n), None, at).is_ok(), "song {n}");
        }
        // A player who is also in their own cooldown hears about that, the shorter wait.
        assert_eq!(
            limits
                .admit(ip(2), None, start + Duration::from_secs(130))
                .err(),
            Some(Refusal::Cooldown(170))
        );
        let later = start + Duration::from_secs(600);
        assert_eq!(
            limits.admit(ip(9), None, later).err(),
            Some(Refusal::Full(3000))
        );
        assert!(
            limits
                .admit(ip(9), None, start + Duration::from_secs(3600))
                .is_ok()
        );
        assert_eq!(
            limits
                .admit(ip(8), None, start + Duration::from_secs(3601))
                .err(),
            Some(Refusal::Full(59)),
            "the next place is free when the second song is an hour old"
        );
    }

    #[test]
    fn a_song_that_failed_gives_the_player_their_turn_back_but_not_the_hours_place() {
        let limits = SongLimits::new(180, 2);
        let start = Instant::now();
        let place = limits.admit(ip(1), Some(ALICE), start).unwrap();
        limits.forgive(place);
        let again = limits.admit(ip(1), Some(ALICE), start + Duration::from_secs(1));
        assert!(again.is_ok(), "no cooldown after a failure");
        assert_eq!(
            limits
                .admit(ip(2), None, start + Duration::from_secs(2))
                .err(),
            Some(Refusal::Full(3598)),
            "both tries were counted for the hour"
        );
    }

    #[test]
    fn no_cooldown_and_no_songs_at_all_are_both_possible() {
        let open = SongLimits::new(0, 5);
        let now = Instant::now();
        assert!(open.admit(ip(1), None, now).is_ok());
        assert!(open.admit(ip(1), None, now).is_ok());
        let closed = SongLimits::new(180, 0);
        assert_eq!(
            closed.admit(ip(1), None, now).err(),
            Some(Refusal::Full(3600))
        );
    }
}
