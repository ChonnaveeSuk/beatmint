//! Raids: everyone who plays a level in the same round fights one boss with shared hit
//! points. Damage is only ever added from a run the server replayed itself (the same replay
//! that produces the signed score), once per paid play.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::PathBuf;
use std::sync::Mutex;

/// The shared boss has this many solo bosses' worth of hit points unless RAID_PARTY_SIZE says
/// otherwise.
pub const DEFAULT_PARTY_SIZE: u64 = 4;
/// Players listed on the host screen.
pub const TOP: usize = 5;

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
    pub seq: u64,
}

pub struct Raids {
    party_size: u64,
    /// Where fights are kept across restarts; None keeps them in memory only.
    dir: Option<PathBuf>,
    fights: Mutex<HashMap<RaidKey, Raid>>,
    changed: tokio::sync::broadcast::Sender<RaidKey>,
}

impl Default for Raids {
    fn default() -> Raids {
        Raids::new(DEFAULT_PARTY_SIZE, None)
    }
}

impl Raids {
    pub fn new(party_size: u64, dir: Option<PathBuf>) -> Raids {
        Raids {
            party_size: party_size.max(1),
            dir,
            fights: Mutex::new(HashMap::new()),
            changed: tokio::sync::broadcast::channel(256).0,
        }
    }

    /// Hit points of the shared boss of a level whose solo boss has `solo_hp`.
    pub fn max_hp(&self, solo_hp: u64) -> u64 {
        solo_hp.max(1).saturating_mul(self.party_size)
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

    /// Runs `change` on the fight, loading it from disk the first time it is asked for.
    /// When `change` says something changed, the fight is stored and announced.
    fn with<T>(
        &self,
        key: &RaidKey,
        solo_hp: u64,
        change: impl FnOnce(&mut Raid) -> (bool, T),
    ) -> T {
        let mut fights = self.fights.lock().expect("not poisoned");
        if !fights.contains_key(key) {
            let stored = self
                .file(key)
                .and_then(|path| std::fs::read(path).ok())
                .and_then(|bytes| serde_json::from_slice::<Raid>(&bytes).ok());
            let fresh = Raid {
                max_hp: self.max_hp(solo_hp),
                ..Raid::default()
            };
            fights.insert(key.clone(), stored.unwrap_or(fresh));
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
        self.with(key, solo_hp, |raid| {
            let mut top: Vec<TopFighter> = raid
                .fighters
                .iter()
                .filter(|(_, fighter)| fighter.damage > 0)
                .map(|(player, fighter)| TopFighter {
                    player: player.clone(),
                    damage: fighter.damage,
                    plays: fighter.plays,
                })
                .collect();
            // Most damage first; the address settles ties, so the order never flickers.
            top.sort_by(|a, b| b.damage.cmp(&a.damage).then(a.player.cmp(&b.player)));
            top.truncate(TOP);
            let damage = raid.damage.min(raid.max_hp);
            let snapshot = Snapshot {
                level_id: key.level_id,
                round: key.round,
                max_hp: raid.max_hp,
                damage,
                hp: raid.max_hp - damage,
                defeated: damage >= raid.max_hp,
                players: raid.fighters.len(),
                plays: raid.counted.len(),
                top,
                seq: raid.seq,
            };
            (false, snapshot)
        })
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
        let raids = Raids::new(2, None);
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
        let raids = Raids::new(4, Some(dir.clone()));
        let mut changes = raids.subscribe();
        raids.credit(&key(3), 500, "0xa", 1, 700);
        assert_eq!(changes.try_recv().unwrap(), key(3));
        assert!(changes.try_recv().is_err(), "a snapshot is not a change");

        let again = Raids::new(4, Some(dir.clone()));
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
