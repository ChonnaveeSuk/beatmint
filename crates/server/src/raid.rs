//! Raids: everyone who plays a level in the same round fights one boss with shared hit
//! points. Damage is only ever added from a run the server replayed itself (the same replay
//! that produces the signed score), once per paid play.
//!
//! Boss Rush: the boss of a round is one of its forms, chosen by the round's number on chain
//! (the first round fights the first form, the next the angry form, then the last, and round
//! again). Each tier has more hit points: ×1, ×1.5, ×2. Nothing here touches how a run is
//! judged or scored; only the shared hit points and the damage tables change.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::Mutex;

/// The shared boss has this many solo bosses' worth of hit points unless RAID_PARTY_SIZE says
/// otherwise.
pub const DEFAULT_PARTY_SIZE: u64 = 4;
/// Players listed on the host screen.
pub const TOP: usize = 5;

/// Forms a boss goes through before the rush starts again, unless BOSS_TIERS says otherwise.
pub const DEFAULT_TIERS: u64 = 3;

/// BOSS_TIERS from the environment: 1 to 3 (a boss has three forms), or the default when unset.
pub fn tiers_from_env() -> Result<u64, String> {
    parse_tiers(std::env::var("BOSS_TIERS").ok().as_deref())
}

fn parse_tiers(text: Option<&str>) -> Result<u64, String> {
    match text {
        Some(text) if !text.trim().is_empty() => match text.trim().parse::<u64>() {
            Ok(tiers) if (1..=crate::boss::FORMS as u64).contains(&tiers) => Ok(tiers),
            _ => Err(format!(
                "BOSS_TIERS must be a whole number from 1 to {}, not {text:?}",
                crate::boss::FORMS
            )),
        },
        _ => Ok(DEFAULT_TIERS),
    }
}

/// RAID_PARTY_SIZE from the environment: 1 to 1000, or the default when unset.
pub fn party_size_from_env() -> Result<u64, String> {
    match std::env::var("RAID_PARTY_SIZE") {
        Ok(text) if !text.trim().is_empty() => match text.trim().parse::<u64>() {
            Ok(size) if (1..=1000).contains(&size) => Ok(size),
            _ => Err(format!(
                "RAID_PARTY_SIZE must be a whole number from 1 to 1000, not {text:?}"
            )),
        },
        _ => Ok(DEFAULT_PARTY_SIZE),
    }
}

/// Which fight: a deployment (chain id and vault), a level and one of its rounds.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct RaidKey {
    pub scope: String,
    pub level_id: u64,
    pub round: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Fighter {
    damage: u64,
    plays: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Raid {
    max_hp: u64,
    damage: u64,
    /// By address, lower case. Someone who has joined and not yet finished a run is here
    /// with no damage.
    fighters: BTreeMap<String, Fighter>,
    /// Paid plays whose damage has been counted; a play is never counted twice.
    counted: BTreeSet<u64>,
    /// Goes up with every change, so a screen can tell a new state from a repeated one.
    seq: u64,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TopFighter {
    pub player: String,
    pub damage: u64,
    pub plays: u32,
}

/// What the host screen shows.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub level_id: u64,
    pub round: u64,
    /// Where this round is in the rush: 1 to `tiers`.
    pub tier: u64,
    pub tiers: u64,
    /// The boss's form fought this round (1 to 3; see `boss::form_of`).
    pub form: usize,
    pub max_hp: u64,
    /// Never more than `max_hp`.
    pub damage: u64,
    pub hp: u64,
    pub defeated: bool,
    /// Everyone who has joined the fight in this round.
    pub players: usize,
    /// Runs whose damage has been counted.
    pub plays: usize,
    pub top: Vec<TopFighter>,
    /// In the last tier of a rush of two or more: the most damage over all of the rush's
    /// rounds, this one included, for the host screen when the last form falls.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rush: Option<Vec<TopFighter>>,
    pub seq: u64,
}

/// The `TOP` players with the most damage; the address settles ties, so the order never flickers.
fn ranked<'a>(fighters: impl IntoIterator<Item = (&'a String, &'a Fighter)>) -> Vec<TopFighter> {
    let mut all: BTreeMap<&String, Fighter> = BTreeMap::new();
    for (player, fighter) in fighters {
        let total = all.entry(player).or_default();
        total.damage = total.damage.saturating_add(fighter.damage);
        total.plays += fighter.plays;
    }
    let mut top: Vec<TopFighter> = all
        .into_iter()
        .filter(|(_, fighter)| fighter.damage > 0)
        .map(|(player, fighter)| TopFighter {
            player: player.clone(),
            damage: fighter.damage,
            plays: fighter.plays,
        })
        .collect();
    top.sort_by(|a, b| b.damage.cmp(&a.damage).then(a.player.cmp(&b.player)));
    top.truncate(TOP);
    top
}

pub struct Raids {
    party_size: u64,
    tiers: u64,
    /// Where fights are kept across restarts; None keeps them in memory only.
    dir: Option<PathBuf>,
    fights: Mutex<HashMap<RaidKey, Raid>>,
    changed: tokio::sync::broadcast::Sender<RaidKey>,
}

impl Default for Raids {
    fn default() -> Raids {
        Raids::new(DEFAULT_PARTY_SIZE, DEFAULT_TIERS, None)
    }
}

impl Raids {
    pub fn new(party_size: u64, tiers: u64, dir: Option<PathBuf>) -> Raids {
        Raids {
            party_size: party_size.max(1),
            tiers: tiers.clamp(1, crate::boss::FORMS as u64),
            dir,
            fights: Mutex::new(HashMap::new()),
            changed: tokio::sync::broadcast::channel(256).0,
        }
    }

    /// Forms in a rush (BOSS_TIERS).
    pub fn tiers(&self) -> u64 {
        self.tiers
    }

    /// The tier a round of a level is: the first round (0 on chain) is tier 1, and after the
    /// last tier the rush starts again.
    pub fn tier(&self, round: u64) -> u64 {
        round % self.tiers + 1
    }

    /// Hit points of the shared boss in `round` of a level whose solo boss has `solo_hp`:
    /// the party's worth, ×1 in tier 1, ×1.5 in tier 2 and ×2 in tier 3.
    pub fn max_hp(&self, solo_hp: u64, round: u64) -> u64 {
        solo_hp
            .max(1)
            .saturating_mul(self.party_size)
            .saturating_mul(self.tier(round) + 1)
            / 2
    }

    /// Wakes whoever watches this fight, with nothing changed: the round on chain has moved
    /// on, and the next look at it shows the new one.
    pub fn nudge(&self, key: &RaidKey) {
        let _ = self.changed.send(key.clone());
    }

    /// Every change to any fight is announced here by its key.
    pub fn subscribe(&self) -> tokio::sync::broadcast::Receiver<RaidKey> {
        self.changed.subscribe()
    }

    fn file(&self, key: &RaidKey) -> Option<PathBuf> {
        let scope: String = key
            .scope
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        Some(
            self.dir
                .as_ref()?
                .join(scope)
                .join(format!("{}-{}.json", key.level_id, key.round)),
        )
    }

    /// The fight from memory, or from disk the first time it is asked for. None when there
    /// is none yet.
    fn load<'a>(
        &self,
        fights: &'a mut HashMap<RaidKey, Raid>,
        key: &RaidKey,
    ) -> Option<&'a mut Raid> {
        if !fights.contains_key(key) {
            let stored = self
                .file(key)
                .and_then(|path| std::fs::read(path).ok())
                .and_then(|bytes| serde_json::from_slice::<Raid>(&bytes).ok())?;
            fights.insert(key.clone(), stored);
        }
        fights.get_mut(key)
    }

    /// Runs `change` on the fight, loading it from disk the first time it is asked for.
    /// When `change` says something changed, the fight is stored and announced.
    fn with<T>(
        &self,
        key: &RaidKey,
        solo_hp: u64,
        change: impl FnOnce(&mut Raid) -> (bool, T),
    ) -> T {
        let mut fights = self.fights.lock().expect("not poisoned");
        if self.load(&mut fights, key).is_none() {
            let fresh = Raid {
                max_hp: self.max_hp(solo_hp, key.round),
                ..Raid::default()
            };
            fights.insert(key.clone(), fresh);
        }
        let raid = fights.get_mut(key).expect("just inserted");
        let (changed, value) = change(raid);
        if changed {
            raid.seq += 1;
            // Small and rare (once per finished run), so written under the lock: the file
            // always holds the newest state.
            if let Some(path) = self.file(key) {
                let written = path
                    .parent()
                    .map_or(Ok(()), std::fs::create_dir_all)
                    .and_then(|()| {
                        let temporary = path.with_extension("tmp");
                        std::fs::write(&temporary, serde_json::to_vec(raid).expect("plain data"))?;
                        std::fs::rename(&temporary, &path)
                    });
                if let Err(e) = written {
                    eprintln!("raid state could not be stored: {e}");
                }
            }
            let _ = self.changed.send(key.clone());
        }
        value
    }

    /// `player` has paid for a play in this round and is about to fight.
    pub fn join(&self, key: &RaidKey, solo_hp: u64, player: &str) {
        self.with(key, solo_hp, |raid| {
            let known = raid.fighters.contains_key(player);
            raid.fighters.entry(player.to_string()).or_default();
            (!known, ())
        });
    }

    /// Adds the damage of a replayed run. Returns false when this play was counted before.
    pub fn credit(
        &self,
        key: &RaidKey,
        solo_hp: u64,
        player: &str,
        play_id: u64,
        damage: u64,
    ) -> bool {
        self.with(key, solo_hp, |raid| {
            if !raid.counted.insert(play_id) {
                return (false, false);
            }
            raid.damage = raid.damage.saturating_add(damage);
            let fighter = raid.fighters.entry(player.to_string()).or_default();
            fighter.damage = fighter.damage.saturating_add(damage);
            fighter.plays += 1;
            (true, true)
        })
    }

    pub fn snapshot(&self, key: &RaidKey, solo_hp: u64) -> Snapshot {
        let tier = self.tier(key.round);
        let mut snapshot = self.with(key, solo_hp, |raid| {
            let damage = raid.damage.min(raid.max_hp);
            let snapshot = Snapshot {
                level_id: key.level_id,
                round: key.round,
                tier,
                tiers: self.tiers,
                form: crate::boss::form_of(tier, self.tiers),
                max_hp: raid.max_hp,
                damage,
                hp: raid.max_hp - damage,
                defeated: damage >= raid.max_hp,
                players: raid.fighters.len(),
                plays: raid.counted.len(),
                top: ranked(&raid.fighters),
                rush: None,
                seq: raid.seq,
            };
            (false, snapshot)
        });
        if self.tiers > 1 && tier == self.tiers {
            snapshot.rush = Some(self.rush_top(key));
        }
        snapshot
    }

    /// The most damage over every round of the rush that `key` ends: its last `tiers` rounds.
    fn rush_top(&self, key: &RaidKey) -> Vec<TopFighter> {
        let first = key.round + 1 - self.tier(key.round);
        let mut fights = self.fights.lock().expect("not poisoned");
        let mut rounds = Vec::new();
        for round in first..=key.round {
            let key = RaidKey {
                round,
                ..key.clone()
            };
            if let Some(raid) = self.load(&mut fights, &key) {
                rounds.push(raid.fighters.clone());
            }
        }
        ranked(rounds.iter().flat_map(|fighters| fighters.iter()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(round: u64) -> RaidKey {
        RaidKey {
            scope: "31337-0xabc".into(),
            level_id: 1,
            round,
        }
    }

    #[test]
    fn damage_adds_up_once_per_play_and_the_boss_falls_at_zero() {
        let raids = Raids::new(2, 1, None);
        let fresh = raids.snapshot(&key(1), 1000);
        assert_eq!(
            (fresh.max_hp, fresh.hp, fresh.players, fresh.seq),
            (2000, 2000, 0, 0)
        );

        raids.join(&key(1), 1000, "0xa");
        raids.join(&key(1), 1000, "0xa");
        assert!(raids.credit(&key(1), 1000, "0xa", 7, 600));
        assert!(
            !raids.credit(&key(1), 1000, "0xa", 7, 600),
            "the same play again"
        );
        assert!(raids.credit(&key(1), 1000, "0xb", 8, 900));
        let mid = raids.snapshot(&key(1), 1000);
        assert_eq!((mid.damage, mid.hp, mid.defeated), (1500, 500, false));
        assert_eq!((mid.players, mid.plays), (2, 2));
        assert_eq!(mid.top[0].player, "0xb");
        assert_eq!(mid.seq, 3, "one join and two credited runs");

        assert!(raids.credit(&key(1), 1000, "0xa", 9, 900));
        let end = raids.snapshot(&key(1), 1000);
        assert_eq!((end.damage, end.hp, end.defeated), (2000, 0, true));
        assert_eq!(
            end.top[0],
            TopFighter {
                player: "0xa".into(),
                damage: 1500,
                plays: 2
            }
        );

        // Another round of the same level is another fight.
        assert_eq!(raids.snapshot(&key(2), 1000).damage, 0);
    }

    #[test]
    fn each_tier_of_the_rush_is_a_form_with_more_hit_points_and_the_rush_starts_again() {
        let raids = Raids::new(2, 3, None);
        let fight = |round: u64| raids.snapshot(&key(round), 1000);
        let tiers: Vec<(u64, usize, u64)> = (0..7)
            .map(|round| {
                let s = fight(round);
                (s.tier, s.form, s.max_hp)
            })
            .collect();
        assert_eq!(
            tiers,
            [
                (1, 1, 2000),
                (2, 2, 3000),
                (3, 3, 4000),
                (1, 1, 2000),
                (2, 2, 3000),
                (3, 3, 4000),
                (1, 1, 2000)
            ],
            "round 0 on chain is the first form; ×1, ×1.5, ×2 of the party's hit points"
        );
        assert!(fight(0).tiers == 3 && fight(0).hp == 2000);
        // Two tiers: the first form, then the last.
        let two = Raids::new(1, 2, None);
        let forms: Vec<(usize, u64)> = (0..3)
            .map(|round| {
                let s = two.snapshot(&key(round), 1000);
                (s.form, s.max_hp)
            })
            .collect();
        assert_eq!(forms, [(1, 1000), (3, 1500), (1, 1000)]);
        // One tier is the raid as it was: one boss, the same hit points every round.
        let one = Raids::new(4, 1, None);
        assert!((0..3).all(|round| {
            let s = one.snapshot(&key(round), 500);
            (s.tier, s.form, s.max_hp, s.rush.is_none()) == (1, 1, 2000, true)
        }));
    }

    #[test]
    fn when_the_last_form_falls_the_damage_of_every_form_of_the_rush_is_added_up() {
        let raids = Raids::new(1, 3, None);
        // Round 0, 1 and 2 are one rush; round 3 starts the next.
        raids.credit(&key(0), 100, "0xa", 1, 100);
        raids.credit(&key(0), 100, "0xb", 2, 30);
        raids.credit(&key(1), 100, "0xb", 3, 150);
        raids.credit(&key(2), 100, "0xc", 4, 120);
        raids.credit(&key(2), 100, "0xa", 5, 90);
        assert_eq!(raids.snapshot(&key(0), 100).rush, None);
        assert_eq!(raids.snapshot(&key(1), 100).rush, None);
        let last = raids.snapshot(&key(2), 100);
        assert!(last.defeated && last.tier == 3);
        let rush: Vec<(&str, u64, u32)> = last
            .rush
            .as_ref()
            .unwrap()
            .iter()
            .map(|f| (f.player.as_str(), f.damage, f.plays))
            .collect();
        assert_eq!(rush, [("0xa", 190, 2), ("0xb", 180, 2), ("0xc", 120, 1)]);
        // This round's table is still this round alone.
        assert_eq!(last.top.len(), 2);
        // The next rush counts from nothing.
        raids.credit(&key(3), 100, "0xd", 6, 10);
        raids.credit(&key(5), 100, "0xd", 7, 10);
        let next = raids.snapshot(&key(5), 100).rush.unwrap();
        assert_eq!(next.len(), 1);
        assert_eq!((next[0].player.as_str(), next[0].damage), ("0xd", 20));
    }

    #[test]
    fn a_fight_stored_before_boss_rush_keeps_the_hit_points_it_had() {
        let dir =
            std::path::PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../target/tmp"))
                .join(format!("raid-rush-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        // Round 1 (tier 2) of a level, written when every round had the party's hit points.
        Raids::new(4, 1, Some(dir.clone())).credit(&key(1), 500, "0xa", 1, 700);
        let now = Raids::new(4, 3, Some(dir.clone())).snapshot(&key(1), 500);
        assert_eq!((now.tier, now.max_hp, now.damage), (2, 2000, 700));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn boss_tiers_is_one_to_three_and_three_when_unset() {
        assert_eq!(parse_tiers(None), Ok(3));
        assert_eq!(parse_tiers(Some(" 2 ")), Ok(2));
        assert_eq!(parse_tiers(Some("1")), Ok(1));
        assert_eq!(parse_tiers(Some("")), Ok(3));
        for wrong in ["0", "4", "x", "-1"] {
            assert!(parse_tiers(Some(wrong)).is_err(), "{wrong}");
        }
    }

    #[test]
    fn only_the_top_five_are_listed_and_ties_keep_their_order() {
        let raids = Raids::default();
        for (play, player) in ["0xc", "0xa", "0xb", "0xd", "0xe", "0xf", "0xg"]
            .iter()
            .enumerate()
        {
            raids.credit(&key(1), 100, player, play as u64, 10);
        }
        raids.join(&key(1), 100, "0xwaiting");
        let snapshot = raids.snapshot(&key(1), 100);
        let listed: Vec<&str> = snapshot.top.iter().map(|f| f.player.as_str()).collect();
        assert_eq!(listed, ["0xa", "0xb", "0xc", "0xd", "0xe"]);
        assert_eq!(
            snapshot.players, 8,
            "someone who joined counts before they finish"
        );
    }

    #[test]
    fn a_fight_survives_a_restart_and_changes_are_announced() {
        let dir =
            std::path::PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../target/tmp"))
                .join(format!("raid-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let raids = Raids::new(4, 1, Some(dir.clone()));
        let mut changes = raids.subscribe();
        raids.credit(&key(3), 500, "0xa", 1, 700);
        assert_eq!(changes.try_recv().unwrap(), key(3));
        assert!(changes.try_recv().is_err(), "a snapshot is not a change");

        let again = Raids::new(4, 1, Some(dir.clone()));
        let snapshot = again.snapshot(&key(3), 500);
        assert_eq!(
            (snapshot.max_hp, snapshot.damage, snapshot.plays),
            (2000, 700, 1)
        );
        assert!(
            !again.credit(&key(3), 500, "0xa", 1, 700),
            "still counted once"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
