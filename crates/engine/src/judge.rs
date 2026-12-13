//! Hit judgement. Integer-only and driven purely by timestamps, so replaying a player's
//! input log on the server gives exactly the score the browser showed.

use crate::beatmap::{Beatmap, LANES, Note};
use serde::{Deserialize, Serialize};

pub const PERFECT_MS: i64 = 45;
pub const GREAT_MS: i64 = 90;
pub const GOOD_MS: i64 = 135;

/// Tunable scoring rules. The browser and the server must use the same values, so change
/// [`Rules::DEFAULT`] rather than passing different rules on each side.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rules {
    /// Points taken off for a stray tap: a press with no note inside the Good window of
    /// its lane. The note is not spent and the combo is kept, so one early or nervous tap
    /// costs little, but hammering every key costs more than it earns.
    pub stray_penalty: u32,
}

impl Rules {
    pub const DEFAULT: Rules = Rules { stray_penalty: 150 };
}

impl Default for Rules {
    fn default() -> Self {
        Self::DEFAULT
    }
}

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
    /// Presses that hit nothing; each one cost `Rules::stray_penalty` points.
    pub stray: u32,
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
    strays: u32,
    rules: Rules,
}

impl Judge {
    /// The beatmap must have passed [`Beatmap::validate`].
    pub fn new(beatmap: &Beatmap) -> Self {
        Self::with_rules(beatmap, Rules::DEFAULT)
    }

    pub fn with_rules(beatmap: &Beatmap, rules: Rules) -> Self {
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
            strays: 0,
            rules,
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

    /// Registers a key press. Returns the notes that timed out before it, and the hit if the
    /// press landed inside the Good window of the next note in its lane. Any other press is a
    /// stray tap: no note is spent, and `Rules::stray_penalty` comes off the score.
    pub fn press(&mut self, t_ms: i64, lane: u8) -> (Vec<u32>, Option<Hit>) {
        let missed = self.advance(t_ms);
        if lane >= LANES {
            return (missed, None);
        }
        let lane = lane as usize;
        // `advance` already retired notes that are too late, so a note out of reach is too early.
        let target = self.lanes[lane].get(self.heads[lane]).and_then(|&idx| {
            let delta = t_ms - i64::from(self.notes[idx as usize].t_ms);
            Grade::for_delta(delta).map(|grade| (idx, grade, delta))
        });
        let Some((idx, grade, delta)) = target else {
            self.strays += 1;
            self.score = self.score.saturating_sub(self.rules.stray_penalty);
            return (missed, None);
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

    pub fn strays(&self) -> u32 {
        self.strays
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
            stray: self.strays,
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

/// Result of replaying an input log.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Replay {
    pub summary: Summary,
    /// Timing error of every hit, in press order.
    pub deltas_ms: Vec<i32>,
}

/// Hits needed before timing can say anything about who was playing.
pub const AUTOMATION_MIN_HITS: usize = 20;
/// No person keeps every hit within this many ms of the note.
pub const AUTOMATION_MAX_ABS_MS: i32 = 2;

impl Replay {
    /// True when the timing is too exact to be a person: the built-in AUTO mode and simple
    /// bots press at the note's own timestamp. A bot that adds human-like jitter passes;
    /// this is a tripwire for honest mistakes and lazy cheats, not proof of a human.
    pub fn looks_automated(&self) -> bool {
        self.deltas_ms.len() >= AUTOMATION_MIN_HITS
            && self
                .deltas_ms
                .iter()
                .all(|delta| delta.abs() <= AUTOMATION_MAX_ABS_MS)
    }
}

/// Replays a whole input log against a beatmap. Used by the server to compute the score it signs.
pub fn replay_log(beatmap: &Beatmap, events: &[InputEvent]) -> Result<Replay, InputLogError> {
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
    let mut deltas_ms = Vec::new();
    for event in events {
        if let (_, Some(hit)) = judge.press(i64::from(event.t_ms), event.lane) {
            deltas_ms.push(hit.delta_ms);
        }
    }
    judge.finish();
    Ok(Replay {
        summary: judge.summary(),
        deltas_ms,
    })
}

pub fn judge_log(beatmap: &Beatmap, events: &[InputEvent]) -> Result<Summary, InputLogError> {
    replay_log(beatmap, events).map(|replay| replay.summary)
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
            rage: None,
            audio_hash: None,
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
            (-136, None),
            (-200, None),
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
    fn stray_presses_cost_points_but_never_a_note_or_the_combo() {
        let b = map(&[(1000, 0), (1500, 0)]);
        let s = judge_log(
            &b,
            &[
                ev(1000, 0), // perfect: 1010
                ev(1000, 1), // wrong lane
                ev(1010, 0), // next note in the lane is 490 ms away
                ev(1500, 0), // perfect with the combo intact: 1020
            ],
        )
        .unwrap();
        assert_eq!((s.perfect, s.miss, s.stray), (2, 0, 2));
        assert_eq!(s.max_combo, 2);
        assert_eq!(s.score, 1010 + 1020 - 2 * Rules::DEFAULT.stray_penalty);
        assert_eq!(s.accuracy_bp, 10_000);
    }

    #[test]
    fn stray_penalty_is_configurable_and_never_goes_below_zero() {
        let b = map(&[(1000, 0)]);
        let mut free = Judge::with_rules(&b, Rules { stray_penalty: 0 });
        let mut harsh = Judge::with_rules(&b, Rules { stray_penalty: 400 });
        for judge in [&mut free, &mut harsh] {
            judge.press(100, 0);
            judge.press(1000, 0);
            judge.press(1100, 2);
            judge.finish();
        }
        assert_eq!(free.score(), 1010);
        // The first stray found an empty score; only the one after the hit could take points.
        assert_eq!(harsh.score(), 1010 - 400);
        assert_eq!((free.strays(), harsh.strays()), (2, 2));
        for _ in 0..10 {
            harsh.press(5000, 1);
        }
        assert_eq!(harsh.score(), 0);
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
    fn pressing_too_early_does_not_spend_the_note() {
        let b = map(&[(1000, 0), (2000, 0)]);
        // 150 ms early is a stray tap; pressing again on time still gets the note.
        let s = judge_log(&b, &[ev(850, 0), ev(1000, 0), ev(2000, 0)]).unwrap();
        assert_eq!((s.perfect, s.miss, s.stray), (2, 0, 1));
        assert_eq!(s.max_combo, 2);
    }

    fn mash_song() -> (Beatmap, Vec<InputEvent>) {
        let notes: Vec<(u32, u8)> = (0..120)
            .map(|i| (1000 + i * 250, ((i * 5 + i / 3) % 4) as u8))
            .collect();
        let honest = notes.iter().map(|&(t, l)| ev(t as i32 + 20, l)).collect();
        (map(&notes), honest)
    }

    #[test]
    fn hammering_every_key_scores_nothing() {
        let (b, honest) = mash_song();
        // All four keys, every 60 ms, for the whole song: every note gets hit on time,
        // so only the stray penalty stands between this and a top score.
        let mash: Vec<InputEvent> = (0..540)
            .flat_map(|i| (0..4).map(move |lane| ev(900 + i * 60, lane)))
            .collect();
        let honest = judge_log(&b, &honest).unwrap();
        let mashed = judge_log(&b, &mash).unwrap();
        assert_eq!(honest.rank, 'S');
        assert_eq!(honest.stray, 0);
        assert!(mashed.stray > 1900, "strays {}", mashed.stray);
        assert!(
            mashed.score * 20 < honest.score,
            "mash {} vs honest {}",
            mashed.score,
            honest.score
        );
    }

    #[test]
    fn pressing_all_keys_once_per_note_window_stays_well_below_honest_play() {
        let (b, honest) = mash_song();
        // The cheapest mash: all four keys once per Good window (every 250 ms, 110 ms off
        // the beat). Each note is hit as a Good and three taps are strays.
        let mash: Vec<InputEvent> = (0..125)
            .flat_map(|i| (0..4).map(move |lane| ev(1110 + i * 250, lane)))
            .collect();
        let honest = judge_log(&b, &honest).unwrap();
        let mashed = judge_log(&b, &mash).unwrap();
        assert!(mashed.good > 100, "the mash does hit notes: {mashed:?}");
        assert!(
            mashed.score * 4 < honest.score,
            "mash {} vs honest {}",
            mashed.score,
            honest.score
        );
        assert!(matches!(mashed.rank, 'C' | 'D'), "rank {}", mashed.rank);
    }

    #[test]
    fn exact_timing_on_every_note_is_flagged_as_automated() {
        let (b, honest) = mash_song();
        let auto: Vec<InputEvent> = b.notes.iter().map(|n| ev(n.t_ms as i32, n.lane)).collect();
        assert!(replay_log(&b, &auto).unwrap().looks_automated());

        // A constant 20 ms offset is not human either, but it is outside the tripwire; a
        // realistic spread certainly is.
        assert!(!replay_log(&b, &honest).unwrap().looks_automated());
        let human: Vec<InputEvent> = b
            .notes
            .iter()
            .enumerate()
            .map(|(i, n)| ev(n.t_ms as i32 + [-31, 12, 4, -9, 27, -2, 18][i % 7], n.lane))
            .collect();
        let replay = replay_log(&b, &human).unwrap();
        assert!(!replay.looks_automated());
        assert_eq!(replay.deltas_ms.len(), 120);
    }

    #[test]
    fn a_short_exact_run_is_not_enough_to_call_it_automated() {
        let b = map(&[(1000, 0), (1500, 1), (2000, 2)]);
        let exact = [ev(1000, 0), ev(1500, 1), ev(2000, 2)];
        assert!(!replay_log(&b, &exact).unwrap().looks_automated());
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
