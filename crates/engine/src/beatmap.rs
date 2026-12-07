//! Beatmap data model. Everything here is integer-only so it hashes and judges identically
//! on every platform.

use serde::{Deserialize, Serialize};
use sha3::{Digest, Keccak256};

pub const LANES: u8 = 4;
pub const FORMAT: u32 = 1;
const MAX_NOTES: usize = 5000;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Difficulty {
    Easy,
    Normal,
    Hard,
}

impl Difficulty {
    pub fn from_u8(v: u8) -> Option<Self> {
        match v {
            0 => Some(Self::Easy),
            1 => Some(Self::Normal),
            2 => Some(Self::Hard),
            _ => None,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    /// Time of the note from the start of the audio, in milliseconds.
    pub t_ms: u32,
    /// Lane 0..=3 (keys D F J K).
    pub lane: u8,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Beatmap {
    pub format: u32,
    pub difficulty: Difficulty,
    /// Tempo × 100 (e.g. 12850 = 128.5 BPM). 0 when no steady tempo was found.
    pub bpm_x100: u32,
    /// Time of the first beat, in milliseconds.
    pub offset_ms: u32,
    pub duration_ms: u32,
    pub notes: Vec<Note>,
    /// The boss's rage phase: the loudest stretch of the song, charted more densely. Only
    /// levels made with BOSS_MODE have one. A beatmap without it reads, writes and hashes
    /// exactly as it did before this field existed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rage: Option<Section>,
}

/// A stretch of the song, from `start_ms` up to but not including `end_ms`.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Section {
    pub start_ms: u32,
    pub end_ms: u32,
}

impl Section {
    pub fn contains(&self, t_ms: i64) -> bool {
        t_ms >= i64::from(self.start_ms) && t_ms < i64::from(self.end_ms)
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum BeatmapError {
    UnsupportedFormat(u32),
    TooManyNotes(usize),
    BadLane { index: usize },
    NotSorted { index: usize },
    PastEnd { index: usize },
    BadRage,
}

impl std::fmt::Display for BeatmapError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::UnsupportedFormat(v) => write!(f, "unsupported beatmap format {v}"),
            Self::TooManyNotes(n) => write!(f, "beatmap has {n} notes, limit is {MAX_NOTES}"),
            Self::BadLane { index } => write!(f, "note {index} has a lane outside 0..=3"),
            Self::NotSorted { index } => write!(f, "note {index} is out of order or duplicated"),
            Self::PastEnd { index } => write!(f, "note {index} is after the end of the song"),
            Self::BadRage => write!(
                f,
                "the rage phase is empty or runs past the end of the song"
            ),
        }
    }
}

impl std::error::Error for BeatmapError {}

impl Beatmap {
    /// Checks the invariants the judge relies on: notes strictly ordered by (time, lane),
    /// valid lanes, and inside the song.
    pub fn validate(&self) -> Result<(), BeatmapError> {
        if self.format != FORMAT {
            return Err(BeatmapError::UnsupportedFormat(self.format));
        }
        if self.notes.len() > MAX_NOTES {
            return Err(BeatmapError::TooManyNotes(self.notes.len()));
        }
        for (index, note) in self.notes.iter().enumerate() {
            if note.lane >= LANES {
                return Err(BeatmapError::BadLane { index });
            }
            if note.t_ms > self.duration_ms {
                return Err(BeatmapError::PastEnd { index });
            }
            if index > 0 && self.notes[index - 1] >= *note {
                return Err(BeatmapError::NotSorted { index });
            }
        }
        if let Some(rage) = self.rage
            && (rage.start_ms >= rage.end_ms || rage.end_ms > self.duration_ms)
        {
            return Err(BeatmapError::BadRage);
        }
        Ok(())
    }

    /// keccak256 over a fixed binary encoding, so the hash does not depend on JSON formatting.
    pub fn hash(&self) -> [u8; 32] {
        let mut h = Keccak256::new();
        h.update(b"BEATMINT");
        h.update(self.format.to_be_bytes());
        h.update([self.difficulty as u8]);
        h.update(self.bpm_x100.to_be_bytes());
        h.update(self.offset_ms.to_be_bytes());
        h.update(self.duration_ms.to_be_bytes());
        h.update((self.notes.len() as u32).to_be_bytes());
        for note in &self.notes {
            h.update(note.t_ms.to_be_bytes());
            h.update([note.lane]);
        }
        // Appended only when present, so levels made before the rage phase keep their hash.
        if let Some(rage) = self.rage {
            h.update(b"RAGE");
            h.update(rage.start_ms.to_be_bytes());
            h.update(rage.end_ms.to_be_bytes());
        }
        h.finalize().into()
    }

    pub fn hash_hex(&self) -> String {
        let mut out = String::with_capacity(66);
        out.push_str("0x");
        for byte in self.hash() {
            out.push_str(&format!("{byte:02x}"));
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Beatmap {
        Beatmap {
            format: FORMAT,
            difficulty: Difficulty::Normal,
            bpm_x100: 12000,
            offset_ms: 0,
            duration_ms: 10_000,
            notes: vec![
                Note {
                    t_ms: 1000,
                    lane: 0,
                },
                Note {
                    t_ms: 1000,
                    lane: 2,
                },
                Note {
                    t_ms: 1500,
                    lane: 1,
                },
            ],
            rage: None,
        }
    }

    #[test]
    fn valid_beatmap_passes() {
        assert_eq!(sample().validate(), Ok(()));
    }

    #[test]
    fn rejects_bad_lane_order_and_range() {
        let mut b = sample();
        b.notes[0].lane = 4;
        assert_eq!(b.validate(), Err(BeatmapError::BadLane { index: 0 }));

        let mut b = sample();
        b.notes.swap(0, 2);
        assert_eq!(b.validate(), Err(BeatmapError::NotSorted { index: 1 }));

        let mut b = sample();
        b.notes[1] = b.notes[0];
        assert_eq!(b.validate(), Err(BeatmapError::NotSorted { index: 1 }));

        let mut b = sample();
        b.duration_ms = 1200;
        assert_eq!(b.validate(), Err(BeatmapError::PastEnd { index: 2 }));
    }

    #[test]
    fn hash_survives_json_round_trip_and_detects_edits() {
        let b = sample();
        let json = serde_json::to_string_pretty(&b).unwrap();
        let back: Beatmap = serde_json::from_str(&json).unwrap();
        assert_eq!(b.hash(), back.hash());
        assert_eq!(b.hash_hex().len(), 66);

        let mut moved = sample();
        moved.notes[2].t_ms += 1;
        assert_ne!(b.hash(), moved.hash());

        let mut relaned = sample();
        relaned.notes[2].lane = 3;
        assert_ne!(b.hash(), relaned.hash());
    }

    #[test]
    fn a_beatmap_without_a_rage_phase_keeps_the_hash_and_json_it_always_had() {
        // The hash of `sample()` as computed before the rage field existed.
        assert_eq!(
            sample().hash_hex(),
            "0x9fca8d8dea8d733d3dab631a2661721f2ddce6d7ad0bed8674044136a6bad6d3"
        );
        let json = serde_json::to_string(&sample()).unwrap();
        assert!(!json.contains("rage"), "{json}");
        // JSON written by an older build has no such key and still reads.
        let old: Beatmap = serde_json::from_str(&json).unwrap();
        assert_eq!(old, sample());
    }

    #[test]
    fn the_rage_phase_is_part_of_the_hash_and_is_validated() {
        let mut b = sample();
        b.rage = Some(Section {
            start_ms: 2000,
            end_ms: 6000,
        });
        assert_eq!(b.validate(), Ok(()));
        assert_ne!(b.hash(), sample().hash());
        let back: Beatmap = serde_json::from_str(&serde_json::to_string(&b).unwrap()).unwrap();
        assert_eq!(back.rage, b.rage);
        assert_eq!(back.hash(), b.hash());

        let mut moved = b.clone();
        moved.rage = Some(Section {
            start_ms: 2001,
            end_ms: 6000,
        });
        assert_ne!(moved.hash(), b.hash());

        for (start_ms, end_ms) in [(6000, 6000), (7000, 6000), (2000, 10_001)] {
            b.rage = Some(Section { start_ms, end_ms });
            assert_eq!(b.validate(), Err(BeatmapError::BadRage));
        }
    }
}
