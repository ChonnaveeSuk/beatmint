//! The rage phase of a boss level, on synthesised audio with a known loud stretch.

use beatmint_engine::boss::{boss_hp, damage, defeated, solo_hp};
use beatmint_engine::{Beatmap, Difficulty, InputEvent, generate, generate_boss, judge_log};

mod common;
use common::{Noise, SR, drum_loop, hat};

const BPM: f64 = 120.0;
const SECONDS: f64 = 60.0;
/// The "chorus" of the test song: louder, and with a hat on every 16th.
const LOUD_FROM_S: f64 = 30.5;
const LOUD_TO_S: f64 = 40.5;

fn song() -> Vec<f32> {
    let mut pcm = drum_loop(BPM, SECONDS, SR);
    let mut noise = Noise(9);
    let sixteenth = 60.0 / BPM / 4.0;
    let mut t = LOUD_FROM_S;
    while t < LOUD_TO_S {
        hat(&mut pcm, SR, t, &mut noise);
        t += sixteenth;
    }
    let (from, to) = (
        (LOUD_FROM_S * f64::from(SR)) as usize,
        (LOUD_TO_S * f64::from(SR)) as usize,
    );
    for sample in &mut pcm[from..to] {
        *sample *= 1.8;
    }
    pcm
}

fn times_in(beatmap: &Beatmap, from_ms: u32, to_ms: u32) -> Vec<u32> {
    let mut times: Vec<u32> = beatmap
        .notes
        .iter()
        .map(|n| n.t_ms)
        .filter(|&t| t >= from_ms && t < to_ms)
        .collect();
    times.dedup();
    times
}

#[test]
fn the_rage_phase_sits_on_the_loudest_stretch_and_is_denser_at_every_difficulty() {
    let pcm = song();
    for difficulty in [Difficulty::Easy, Difficulty::Normal, Difficulty::Hard] {
        let plain = generate(&pcm, SR, difficulty).unwrap();
        let boss = generate_boss(&pcm, SR, difficulty).unwrap();
        assert_eq!(plain.rage, None, "an ordinary level has no rage phase");
        boss.validate().unwrap();
        let rage = boss
            .rage
            .unwrap_or_else(|| panic!("{difficulty:?}: no rage phase"));

        let length = rage.end_ms - rage.start_ms;
        assert!(
            (6000..=10_000).contains(&length),
            "{difficulty:?}: {length} ms long"
        );
        assert!(
            f64::from(rage.start_ms) >= LOUD_FROM_S * 1000.0 - 600.0
                && f64::from(rage.end_ms) <= LOUD_TO_S * 1000.0 + 600.0,
            "{difficulty:?}: rage {}..{} is not inside the loud stretch",
            rage.start_ms,
            rage.end_ms
        );

        let before = times_in(&plain, rage.start_ms, rage.end_ms).len();
        let after = times_in(&boss, rage.start_ms, rage.end_ms).len();
        // Hard is close to a note on every 16th already, so it has the least room to grow.
        let growth = if difficulty == Difficulty::Hard {
            1.15
        } else {
            1.25
        };
        assert!(
            after as f64 >= before as f64 * growth,
            "{difficulty:?}: {after} note times in the rage phase, {before} without it"
        );
        // Denser than the rest of the same chart, too.
        let inside_nps = after as f64 / (f64::from(length) / 1000.0);
        let outside =
            times_in(&boss, 0, rage.start_ms).len() + times_in(&boss, rage.end_ms, u32::MAX).len();
        let outside_nps = outside as f64 / ((f64::from(boss.duration_ms - length)) / 1000.0);
        assert!(
            inside_nps > outside_nps * 1.2,
            "{difficulty:?}: {inside_nps:.2} notes/s inside, {outside_nps:.2} outside"
        );

        // Outside the phase the chart keeps the times it had.
        assert_eq!(
            times_in(&boss, 0, rage.start_ms),
            times_in(&plain, 0, rage.start_ms),
            "{difficulty:?}: notes before the rage phase moved"
        );
        assert_eq!(
            times_in(&boss, rage.end_ms, u32::MAX),
            times_in(&plain, rage.end_ms, u32::MAX),
            "{difficulty:?}: notes after the rage phase moved"
        );
    }
}

#[test]
fn the_rage_phase_stays_playable() {
    let pcm = song();
    for difficulty in [Difficulty::Easy, Difficulty::Normal, Difficulty::Hard] {
        let boss = generate_boss(&pcm, SR, difficulty).unwrap();
        let rage = boss.rage.unwrap();
        let limits = difficulty.rage_profile();
        let times = times_in(&boss, rage.start_ms, rage.end_ms);
        for pair in times.windows(2) {
            assert!(
                f64::from(pair[1] - pair[0]) >= limits.min_gap_ms - 1.5,
                "{difficulty:?}: notes {} and {} are too close",
                pair[0],
                pair[1]
            );
        }
        for window_start in &times {
            let in_window = times
                .iter()
                .filter(|&&t| t >= *window_start && t < window_start + 2000)
                .count();
            assert!(
                in_window as f64 <= limits.max_nps * 2.0,
                "{difficulty:?}: {in_window} note times in 2 s"
            );
        }
        let mut last_in_lane = [None::<u32>; 4];
        for note in boss
            .notes
            .iter()
            .filter(|n| rage.contains(i64::from(n.t_ms)))
        {
            if let Some(previous) = last_in_lane[note.lane as usize] {
                assert!(
                    f64::from(note.t_ms - previous) >= limits.jack_gap_ms - 1.5,
                    "{difficulty:?}: lane {} repeats after {} ms",
                    note.lane,
                    note.t_ms - previous
                );
            }
            last_in_lane[note.lane as usize] = Some(note.t_ms);
        }
        // Nothing dense before the warning has had time to show.
        assert!(rage.start_ms >= boss.notes[0].t_ms + 4000 + 1500);
    }
}

#[test]
fn the_same_song_always_gives_the_same_boss_chart_and_hash() {
    let pcm = song();
    let first = generate_boss(&pcm, SR, Difficulty::Normal).unwrap();
    let second = generate_boss(&pcm, SR, Difficulty::Normal).unwrap();
    assert_eq!(first, second);
    assert_eq!(first.hash(), second.hash());
    // The hash is of the chart that is played: it survives the trip through JSON, and it
    // is not the hash of the level without a boss.
    let back: Beatmap = serde_json::from_str(&serde_json::to_string(&first).unwrap()).unwrap();
    assert_eq!(back.hash_hex(), first.hash_hex());
    assert_ne!(
        first.hash(),
        generate(&pcm, SR, Difficulty::Normal).unwrap().hash()
    );
}

#[test]
fn a_song_too_short_for_a_rage_phase_gets_the_ordinary_chart() {
    let pcm = drum_loop(BPM, 12.0, SR);
    let plain = generate(&pcm, SR, Difficulty::Normal).unwrap();
    let boss = generate_boss(&pcm, SR, Difficulty::Normal).unwrap();
    assert_eq!(boss.rage, None);
    assert_eq!(boss, plain);
    assert_eq!(boss.hash(), plain.hash());
}

#[test]
fn a_song_without_a_steady_tempo_still_gets_a_rage_phase_from_what_is_heard() {
    // Clicks at irregular times, crowded in the loud stretch.
    let mut pcm = vec![0f32; (45.0 * f64::from(SR)) as usize];
    let mut noise = Noise(3);
    let mut t = 0.8;
    let mut step = 0u32;
    while t < 44.0 {
        common::snare(&mut pcm, SR, t, &mut noise);
        step = step.wrapping_mul(1_103_515_245).wrapping_add(12_345);
        let jitter = f64::from((step >> 16) % 400) / 1000.0;
        t += if (20.0..30.0).contains(&t) {
            0.16 + jitter * 0.3
        } else {
            0.55 + jitter
        };
    }
    // Easy thins the most, so its rage limits have something to let through.
    let boss = generate_boss(&pcm, SR, Difficulty::Easy).unwrap();
    boss.validate().unwrap();
    assert_eq!(boss.bpm_x100, 0, "the test song must have no steady tempo");
    let rage = boss.rage.expect("a rage phase from the raw onsets");
    assert!(rage.start_ms >= 17_000 && rage.end_ms <= 33_000, "{rage:?}");
    let plain = generate(&pcm, SR, Difficulty::Easy).unwrap();
    assert!(
        times_in(&boss, rage.start_ms, rage.end_ms).len()
            > times_in(&plain, rage.start_ms, rage.end_ms).len()
    );
}

#[test]
fn a_clean_run_beats_the_boss_and_an_idle_one_does_not() {
    let boss = generate_boss(&song(), SR, Difficulty::Normal).unwrap();
    let hp = solo_hp(&boss);
    assert_eq!(hp, boss_hp(boss.notes.len(), Difficulty::Normal));

    // Every note 20 ms late: all Perfect.
    let clean: Vec<InputEvent> = boss
        .notes
        .iter()
        .map(|n| InputEvent {
            t_ms: n.t_ms as i32 + 20,
            lane: n.lane,
        })
        .collect();
    let summary = judge_log(&boss, &clean).unwrap();
    assert_eq!(damage(&summary), boss.notes.len() as u32 * 100);
    assert!(defeated(&boss, &summary));

    // Half the notes, each 100 ms late (Good): not enough.
    let sloppy: Vec<InputEvent> = boss
        .notes
        .iter()
        .step_by(2)
        .map(|n| InputEvent {
            t_ms: n.t_ms as i32 + 100,
            lane: n.lane,
        })
        .collect();
    let summary = judge_log(&boss, &sloppy).unwrap();
    assert!(damage(&summary) > 0 && damage(&summary) < hp);
    assert!(!defeated(&boss, &summary));

    let idle = judge_log(&boss, &[]).unwrap();
    assert_eq!(damage(&idle), 0);
    assert!(!defeated(&boss, &idle));
}
