//! Fixed input logs with the scores they must produce. The same file is replayed through
//! the WASM build by `web/src/engine.replay.test.ts`, so the browser, the server and this
//! native build are all held to identical results.
//!
//! After an intentional rule change, regenerate with:
//!     BLESS=1 cargo test -p beatmint-engine --test replay_golden

use beatmint_engine::beatmap::FORMAT;
use beatmint_engine::{Beatmap, Difficulty, InputEvent, Note, Summary, judge_log};
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, PartialEq, Debug)]
struct Case {
    name: String,
    beatmap: Beatmap,
    events: Vec<InputEvent>,
    summary: Summary,
}

struct Rng(u64);

impl Rng {
    fn below(&mut self, n: u64) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        (self.0 >> 33) % n
    }
}

fn beatmap(seed: u64, notes: usize) -> Beatmap {
    let mut rng = Rng(seed);
    let mut t = 1000u32;
    let mut out: Vec<Note> = Vec::new();
    while out.len() < notes {
        t += [125, 250, 250, 375, 500][rng.below(5) as usize];
        let lane = rng.below(4) as u8;
        out.push(Note { t_ms: t, lane });
        if rng.below(8) == 0 {
            out.push(Note {
                t_ms: t,
                lane: (lane + 1 + rng.below(3) as u8) % 4,
            });
        }
    }
    out.sort();
    let beatmap = Beatmap {
        format: FORMAT,
        difficulty: Difficulty::Hard,
        bpm_x100: 12000,
        offset_ms: 0,
        duration_ms: t + 3000,
        notes: out,
        rage: None,
        audio_hash: None,
    };
    beatmap.validate().unwrap();
    beatmap
}

/// A player with the given timing spread who skips some notes and adds stray presses.
fn player(
    beatmap: &Beatmap,
    seed: u64,
    spread_ms: u64,
    skip_one_in: u64,
    stray_one_in: u64,
) -> Vec<InputEvent> {
    let mut rng = Rng(seed);
    let mut events = Vec::new();
    for note in &beatmap.notes {
        if rng.below(skip_one_in) == 0 {
            continue;
        }
        let offset = rng.below(spread_ms * 2 + 1) as i32 - spread_ms as i32;
        events.push(InputEvent {
            t_ms: note.t_ms as i32 + offset,
            lane: note.lane,
        });
        if rng.below(stray_one_in) == 0 {
            let stray = rng.below(400) as i32 - 200;
            events.push(InputEvent {
                t_ms: note.t_ms as i32 + stray,
                lane: rng.below(4) as u8,
            });
        }
    }
    events.sort_by_key(|e| e.t_ms);
    events
}

fn cases() -> Vec<Case> {
    let mut cases = Vec::new();
    let mut add = |name: &str, beatmap: Beatmap, events: Vec<InputEvent>| {
        let summary = judge_log(&beatmap, &events).unwrap();
        cases.push(Case {
            name: name.to_string(),
            beatmap,
            events,
            summary,
        });
    };
    let map = beatmap(1, 300);
    add("tight player", map.clone(), player(&map, 11, 30, 50, 40));
    add("average player", map.clone(), player(&map, 12, 90, 12, 10));
    add(
        "sloppy player with many strays",
        map.clone(),
        player(&map, 13, 180, 4, 2),
    );
    add("nothing pressed", map.clone(), Vec::new());
    add(
        "every key every 60 ms",
        map.clone(),
        (0..2000)
            .map(|i| InputEvent {
                t_ms: 500 + (i / 4) * 60,
                lane: (i % 4) as u8,
            })
            .collect(),
    );
    let dense = beatmap(2, 1200);
    add(
        "long dense chart",
        dense.clone(),
        player(&dense, 14, 70, 20, 15),
    );
    cases
}

#[test]
fn golden_replays_still_produce_the_recorded_scores() {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/golden/replays.json");
    let current = cases();
    if std::env::var_os("BLESS").is_some() {
        std::fs::write(path, serde_json::to_string(&current).unwrap()).unwrap();
    }
    let recorded: Vec<Case> =
        serde_json::from_str(&std::fs::read_to_string(path).expect("run with BLESS=1 once"))
            .unwrap();
    assert_eq!(recorded.len(), current.len());
    for (recorded, current) in recorded.iter().zip(&current) {
        // Replay the recorded log itself, so a change in the judge (not in this generator) is what fails.
        let replayed = judge_log(&recorded.beatmap, &recorded.events).unwrap();
        assert_eq!(replayed, recorded.summary, "case '{}'", recorded.name);
        assert_eq!(
            recorded, current,
            "case '{}' no longer matches its generator",
            recorded.name
        );
    }
    // The set must exercise every grade, or it proves little.
    let all = &recorded[1].summary;
    assert!(
        all.perfect > 0 && all.great > 0 && all.good > 0 && all.miss > 0,
        "{all:?}"
    );
}

#[test]
fn replaying_the_same_log_always_gives_the_same_summary() {
    let map = beatmap(3, 500);
    let events = player(&map, 21, 120, 8, 5);
    let first = judge_log(&map, &events).unwrap();
    for _ in 0..50 {
        assert_eq!(judge_log(&map, &events).unwrap(), first);
    }
    // Serialising and parsing both sides, as the server will, must not change the result.
    let map_again: Beatmap = serde_json::from_str(&serde_json::to_string(&map).unwrap()).unwrap();
    let events_again: Vec<InputEvent> =
        serde_json::from_str(&serde_json::to_string(&events).unwrap()).unwrap();
    assert_eq!(judge_log(&map_again, &events_again).unwrap(), first);
}
