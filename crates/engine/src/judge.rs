//! Hit judgement. Integer-only and driven purely by timestamps, so replaying a player's
//! input log on the server gives exactly the score the browser showed.

use crate::beatmap::{Beatmap, LANES, Note};
use serde::{Deserialize, Serialize};

pub const PERFECT_MS: i64 = 45;
pub const GREAT_MS: i64 = 90;
pub const GOOD_MS: i64 = 135;
/// A press this far ahead of a note (but outside the Good window) spends the note as a Miss.
/// Without this, hammering every key would collect hits for free.
pub const EARLY_MISS_MS: i64 = 200;

/// Combo stops adding bonus past this many consecutive hits.
const COMBO_CAP: u32 = 50;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Grade {
    Perfect = 0,
    Great = 1,
    Good = 2,
    Miss = 3,
}

impl Grade {
    fn base_score(self) -> u32 {
        match self {
            Grade::Perfect => 1000,
            Grade::Great => 700,
            Grade::Good => 400,
            Grade::Miss => 0,
        }
    }

    /// Accuracy weight out of 100.
    fn weight(self) -> u32 {
        match self {
            Grade::Perfect => 100,
            Grade::Great => 70,
            Grade::Good => 40,
            Grade::Miss => 0,
        }
    }

    fn for_delta(delta_ms: i64) -> Option<Grade> {
        match delta_ms.abs() {
            d if d <= PERFECT_MS => Some(Grade::Perfect),
            d if d <= GREAT_MS => Some(Grade::Great),
            d if d <= GOOD_MS => Some(Grade::Good),
            _ => None,
        }
    }
}

/// One key press: when it happened (ms from the start of the audio) and in which lane.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InputEvent {
    pub t_ms: i32,
    pub lane: u8,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Hit {
    /// Index of the note in the beatmap.
    pub note: u32,
    pub grade: Grade,
    /// Press time minus note time: negative is early, positive is late.
    pub delta_ms: i32,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Summary {
    pub score: u32,
    pub max_combo: u32,
    /// Accuracy in basis points (10000 = 100%).
    pub accuracy_bp: u32,
    pub perfect: u32,
    pub great: u32,
    pub good: u32,
    pub miss: u32,
    pub rank: char,
}

pub struct Judge {
    notes: Vec<Note>,
    /// Note indices per lane, in time order.
    lanes: [Vec<u32>; LANES as usize],
    /// Next unjudged position in each lane's list.
    heads: [usize; LANES as usize],
    combo: u32,
    max_combo: u32,
    score: u32,
    counts: [u32; 4],
    weight_sum: u32,
}

impl Judge {
    /// The beatmap must have passed [`Beatmap::validate`].
    pub fn new(beatmap: &Beatmap) -> Self {
        let mut lanes: [Vec<u32>; LANES as usize] = Default::default();
        for (i, note) in beatmap.notes.iter().enumerate() {
            lanes[note.lane as usize].push(i as u32);
        }
        Judge {
            notes: beatmap.notes.clone(),
            lanes,
            heads: [0; LANES as usize],
            combo: 0,
            max_combo: 0,
            score: 0,
            counts: [0; 4],
            weight_sum: 0,
        }
    }

    /// Marks every note whose window closed before `now_ms` as missed and returns their indices.
    pub fn advance(&mut self, now_ms: i64) -> Vec<u32> {
        let mut missed = Vec::new();
        for lane in 0..LANES as usize {
            while let Some(&idx) = self.lanes[lane].get(self.heads[lane]) {
                if i64::from(self.notes[idx as usize].t_ms) + GOOD_MS >= now_ms {
                    break;
                }
                missed.push(idx);
                self.heads[lane] += 1;
            }
        }
        // Note indices are already in (time, lane) order.
        missed.sort_unstable();
        for _ in &missed {
            self.apply(Grade::Miss);
        }
        missed
    }

    /// Registers a key press. Returns the notes that timed out before it and what the press
    /// did to the next note in its lane, if anything: a hit, or a `Miss` when it came
    /// 136–200 ms early. A press further than that from any note is ignored.
    pub fn press(&mut self, t_ms: i64, lane: u8) -> (Vec<u32>, Option<Hit>) {
        let missed = self.advance(t_ms);
        if lane >= LANES {
            return (missed, None);
        }
        let lane = lane as usize;
        let Some(&idx) = self.lanes[lane].get(self.heads[lane]) else {
            return (missed, None);
        };
        let delta = t_ms - i64::from(self.notes[idx as usize].t_ms);
        // `advance` already retired notes that are too late, so only "too early" is left to rule out.
        let grade = match Grade::for_delta(delta) {
            Some(grade) => grade,
            None if delta >= -EARLY_MISS_MS => Grade::Miss,
            None => return (missed, None),
        };
        self.heads[lane] += 1;
        self.apply(grade);
        (
            missed,
            Some(Hit {
                note: idx,
                grade,
                delta_ms: delta as i32,
            }),
        )
    }

    /// Call once the song is over: everything still unjudged becomes a miss.
    pub fn finish(&mut self) -> Vec<u32> {
        self.advance(i64::MAX)
    }

    fn apply(&mut self, grade: Grade) {
        self.counts[grade as usize] += 1;
        self.weight_sum += grade.weight();
        if grade == Grade::Miss {
            self.combo = 0;
            return;
        }
        self.combo += 1;
        self.max_combo = self.max_combo.max(self.combo);
        let base = grade.base_score();
        self.score += base + base * self.combo.min(COMBO_CAP) / 100;
    }

    pub fn combo(&self) -> u32 {
        self.combo
    }

    pub fn score(&self) -> u32 {
        self.score
    }

    pub fn summary(&self) -> Summary {
        let judged: u32 = self.counts.iter().sum();
        let accuracy_bp = (self.weight_sum * 100).checked_div(judged).unwrap_or(0);
        let rank = match accuracy_bp {
            9500.. => 'S',
            9000.. => 'A',
            8000.. => 'B',
            7000.. => 'C',
            _ => 'D',
        };
        Summary {
            score: self.score,
            max_combo: self.max_combo,
            accuracy_bp,
            perfect: self.counts[Grade::Perfect as usize],
            great: self.counts[Grade::Great as usize],
            good: self.counts[Grade::Good as usize],
            miss: self.counts[Grade::Miss as usize],
            rank,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum InputLogError {
    OutOfOrder { index: usize },
    BadLane { index: usize },
    TooManyEvents(usize),
}

impl std::fmt::Display for InputLogError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::OutOfOrder { index } => {
                write!(f, "input {index} is earlier than the one before it")
            }
            Self::BadLane { index } => write!(f, "input {index} has a lane outside 0..=3"),
            Self::TooManyEvents(n) => write!(
                f,
                "input log has {n} events, which is more than this beatmap allows"
            ),
        }
    }
}

impl std::error::Error for InputLogError {}

/// Replays a whole input log against a beatmap. Used by the server to compute the score it signs.
pub fn judge_log(beatmap: &Beatmap, events: &[InputEvent]) -> Result<Summary, InputLogError> {
    let limit = beatmap.notes.len() * 10 + 1000;
    if events.len() > limit {
        return Err(InputLogError::TooManyEvents(events.len()));
    }
    for (index, event) in events.iter().enumerate() {
        if event.lane >= LANES {
            return Err(InputLogError::BadLane { index });
        }
        if index > 0 && events[index - 1].t_ms > event.t_ms {
            return Err(InputLogError::OutOfOrder { index });
        }
    }
    let mut judge = Judge::new(beatmap);
    for event in events {
        judge.press(i64::from(event.t_ms), event.lane);
    }
    judge.finish();
    Ok(judge.summary())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::beatmap::{Difficulty, FORMAT};

    fn map(notes: &[(u32, u8)]) -> Beatmap {
        let b = Beatmap {
            format: FORMAT,
            difficulty: Difficulty::Normal,
            bpm_x100: 12000,
            offset_ms: 0,
            duration_ms: 60_000,
            notes: notes
                .iter()
                .map(|&(t_ms, lane)| Note { t_ms, lane })
                .collect(),
        };
        b.validate().unwrap();
        b
    }

    fn ev(t_ms: i32, lane: u8) -> InputEvent {
        InputEvent { t_ms, lane }
    }

    #[test]
    fn grades_follow_window_boundaries_on_both_sides() {
        for (delta, expected) in [
            (0, Some(Grade::Perfect)),
            (45, Some(Grade::Perfect)),
            (-45, Some(Grade::Perfect)),
            (46, Some(Grade::Great)),
            (-90, Some(Grade::Great)),
            (91, Some(Grade::Good)),
            (-135, Some(Grade::Good)),
            (135, Some(Grade::Good)),
            (-136, Some(Grade::Miss)),
            (-200, Some(Grade::Miss)),
            (-201, None),
        ] {
            let mut judge = Judge::new(&map(&[(1000, 0)]));
            let (_, hit) = judge.press(1000 + delta, 0);
            assert_eq!(hit.map(|h| h.grade), expected, "delta {delta}");
            if let Some(hit) = hit {
                assert_eq!(hit.delta_ms as i64, delta);
            }
        }
    }

    #[test]
    fn press_after_window_closes_is_a_miss_not_a_hit() {
        let mut judge = Judge::new(&map(&[(1000, 0)]));
        let (missed, hit) = judge.press(1136, 0);
        assert_eq!(missed, vec![0]);
        assert_eq!(hit, None);
        assert_eq!(judge.summary().miss, 1);
    }

    #[test]
    fn all_perfect_gives_full_accuracy_and_exact_score() {
        let b = map(&[(1000, 0), (1500, 1), (2000, 2)]);
        let s = judge_log(&b, &[ev(1000, 0), ev(1500, 1), ev(2000, 2)]).unwrap();
        // 1000 + 1% per combo step: 1010 + 1020 + 1030
        assert_eq!(s.score, 3060);
        assert_eq!((s.perfect, s.great, s.good, s.miss), (3, 0, 0, 0));
        assert_eq!(s.max_combo, 3);
        assert_eq!(s.accuracy_bp, 10_000);
        assert_eq!(s.rank, 'S');
    }

    #[test]
    fn combo_bonus_is_capped() {
        let notes: Vec<(u32, u8)> = (0..60).map(|i| (1000 + i * 500, 0)).collect();
        let events: Vec<InputEvent> = notes.iter().map(|&(t, l)| ev(t as i32, l)).collect();
        let s = judge_log(&map(&notes), &events).unwrap();
        let expected: u32 = (1..=60u32).map(|c| 1000 + 1000 * c.min(50) / 100).sum();
        assert_eq!(s.score, expected);
        assert_eq!(s.max_combo, 60);
    }

    #[test]
    fn miss_breaks_combo_and_max_combo_is_kept() {
        let b = map(&[(1000, 0), (1500, 0), (2000, 0), (2500, 0)]);
        let s = judge_log(&b, &[ev(1000, 0), ev(1500, 0), ev(2500, 0)]).unwrap();
        assert_eq!((s.perfect, s.miss), (3, 1));
        assert_eq!(s.max_combo, 2);
        // combo restarts at 1 after the miss: 1010 + 1020 + 1010
        assert_eq!(s.score, 3040);
        assert_eq!(s.accuracy_bp, 7500);
        assert_eq!(s.rank, 'C');
    }

    #[test]
    fn wrong_lane_and_stray_presses_are_ignored() {
        let b = map(&[(1000, 0)]);
        let s = judge_log(
            &b,
            &[
                ev(200, 0),
                ev(1000, 1),
                ev(1000, 3),
                ev(1010, 0),
                ev(1020, 0),
            ],
        )
        .unwrap();
        assert_eq!((s.perfect, s.miss), (1, 0));
        assert_eq!(s.score, 1010);
    }

    #[test]
    fn one_press_cannot_hit_two_notes_of_a_chord() {
        let b = map(&[(1000, 0), (1000, 2)]);
        let s = judge_log(&b, &[ev(1000, 0)]).unwrap();
        assert_eq!((s.perfect, s.miss), (1, 1));
    }

    #[test]
    fn press_takes_the_earliest_open_note_in_its_lane() {
        let mut judge = Judge::new(&map(&[(1000, 0), (1200, 0)]));
        let (_, first) = judge.press(1100, 0);
        assert_eq!(first.unwrap().note, 0);
        let (_, second) = judge.press(1200, 0);
        assert_eq!(second.unwrap().note, 1);
    }

    #[test]
    fn no_input_misses_everything() {
        let s = judge_log(&map(&[(1000, 0), (1500, 3)]), &[]).unwrap();
        assert_eq!((s.miss, s.score, s.accuracy_bp, s.rank), (2, 0, 0, 'D'));
    }

    #[test]
    fn empty_beatmap_scores_zero() {
        let s = judge_log(&map(&[]), &[ev(100, 0)]).unwrap();
        assert_eq!((s.score, s.accuracy_bp, s.max_combo), (0, 0, 0));
    }

    #[test]
    fn rejects_malformed_logs() {
        let b = map(&[(1000, 0)]);
        assert_eq!(
            judge_log(&b, &[ev(500, 0), ev(400, 0)]),
            Err(InputLogError::OutOfOrder { index: 1 })
        );
        assert_eq!(
            judge_log(&b, &[ev(500, 4)]),
            Err(InputLogError::BadLane { index: 0 })
        );
        let spam = vec![ev(0, 0); 1011];
        assert_eq!(
            judge_log(&b, &spam),
            Err(InputLogError::TooManyEvents(1011))
        );
    }

    #[test]
    fn pressing_too_early_spends_the_note_as_a_miss() {
        let b = map(&[(1000, 0), (2000, 0)]);
        // 150 ms early: the note is gone, and pressing again on time cannot recover it.
        let s = judge_log(&b, &[ev(850, 0), ev(1000, 0), ev(2000, 0)]).unwrap();
        assert_eq!((s.perfect, s.miss), (1, 1));
        assert_eq!(s.max_combo, 1);
    }

    #[test]
    fn hammering_every_key_scores_far_below_honest_play() {
        let notes: Vec<(u32, u8)> = (0..120)
            .map(|i| (1000 + i * 250, ((i * 5 + i / 3) % 4) as u8))
            .collect();
        let b = map(&notes);
        let honest: Vec<InputEvent> = notes.iter().map(|&(t, l)| ev(t as i32 + 20, l)).collect();
        // All four keys, every 60 ms, for the whole song.
        let mash: Vec<InputEvent> = (0..540)
            .flat_map(|i| (0..4).map(move |lane| ev(900 + i * 60, lane)))
            .collect();

        let honest = judge_log(&b, &honest).unwrap();
        let mashed = judge_log(&b, &mash).unwrap();
        assert_eq!(honest.rank, 'S');
        assert_eq!(mashed.rank, 'D');
        assert!(
            mashed.miss * 10 >= 120 * 9,
            "mashing should miss nearly everything, missed {}",
            mashed.miss
        );
        assert!(
            mashed.score * 20 < honest.score,
            "mash {} vs honest {}",
            mashed.score,
            honest.score
        );
    }

    /// The live game calls `advance` every frame; the server only replays presses.
    /// Both must land on the same summary.
    #[test]
    fn frame_by_frame_play_matches_log_replay() {
        let notes: Vec<(u32, u8)> = (0..40)
            .map(|i| (1000 + i * 230, (i * 7 % 4) as u8))
            .collect();
        let b = map(&notes);
        // A sloppy player: varying offsets, some skipped notes, some stray presses.
        let mut events = Vec::new();
        for (i, &(t, lane)) in notes.iter().enumerate() {
            if i % 6 == 5 {
                continue;
            }
            let offset = [-120, -60, -20, 0, 30, 80, 140][i % 7];
            events.push(ev(t as i32 + offset, lane));
            if i % 9 == 0 {
                events.push(ev(t as i32 + offset + 5, (lane + 1) % 4));
            }
        }
        events.sort_by_key(|e| e.t_ms);

        let replayed = judge_log(&b, &events).unwrap();

        let mut live = Judge::new(&b);
        let mut next = 0;
        let mut now = 0i64;
        while now < 12_000 {
            while next < events.len() && i64::from(events[next].t_ms) <= now {
                live.press(i64::from(events[next].t_ms), events[next].lane);
                next += 1;
            }
            live.advance(now);
            now += 7;
        }
        live.finish();

        assert_eq!(live.summary(), replayed);
        assert!(replayed.miss > 0 && replayed.perfect > 0 && replayed.good > 0);
    }
}
