//! End-to-end tests of beatmap generation on synthesised audio with a known tempo.

use beatmint_engine::generate::{INTRO_MIN_GAP_MS, INTRO_MS};
use beatmint_engine::onset::{pick_onsets, spectral_flux};
use beatmint_engine::tempo::estimate;
use beatmint_engine::{Beatmap, Difficulty, generate};

mod common;
use common::{Noise, SR, click_track, drum_loop, snare};

fn nearest_distance(sorted: &[f64], t: f64) -> f64 {
    let at = sorted.partition_point(|&v| v < t);
    [at.checked_sub(1), Some(at)]
        .into_iter()
        .flatten()
        .filter_map(|i| sorted.get(i))
        .map(|v| (v - t).abs())
        .fold(f64::MAX, f64::min)
}

fn note_times(beatmap: &Beatmap) -> Vec<f64> {
    let mut times: Vec<f64> = beatmap.notes.iter().map(|n| f64::from(n.t_ms)).collect();
    times.dedup();
    times
}

#[test]
fn every_click_is_detected_close_to_its_true_time() {
    // 113 BPM from 503 ms: clicks land at many different positions relative to the analysis frames.
    let (pcm, clicks) = click_track(113.0, 0.503, 20.0, SR);
    let onsets = pick_onsets(&spectral_flux(&pcm, SR));
    assert_eq!(onsets.len(), clicks.len(), "one onset per click, no extras");

    let errors: Vec<f64> = onsets
        .iter()
        .zip(&clicks)
        .map(|(o, c)| o.t_ms - c)
        .collect();
    let mean = errors.iter().sum::<f64>() / errors.len() as f64;
    let worst = errors.iter().fold(0f64, |m, e| m.max(e.abs()));
    assert!(
        mean.abs() < 4.0,
        "onsets should not be systematically early or late, mean error {mean:.1} ms"
    );
    assert!(worst < 12.0, "worst onset error {worst:.1} ms");
}

#[test]
fn tempo_and_phase_are_recovered_from_click_tracks() {
    for (bpm, first_s) in [
        (75.0, 0.4),
        (100.0, 0.5),
        (128.0, 0.37),
        (150.0, 0.61),
        (174.0, 0.5),
    ] {
        let (pcm, clicks) = click_track(bpm, first_s, 45.0, SR);
        let onsets = pick_onsets(&spectral_flux(&pcm, SR));
        let tempo = estimate(&onsets).unwrap_or_else(|| panic!("no tempo found at {bpm} BPM"));
        assert!(
            (tempo.bpm() - bpm).abs() < 0.1,
            "expected {bpm} BPM, got {:.2}",
            tempo.bpm()
        );
        assert!(
            tempo.confidence > 0.8,
            "clicks should sit tightly on the grid at {bpm} BPM"
        );

        // The grid must still line up with the last click, 45 s in.
        let last = clicks[clicks.len() - 1];
        let beats = ((last - tempo.offset_ms) / tempo.period_ms).round();
        let drift = tempo.offset_ms + beats * tempo.period_ms - last;
        assert!(
            drift.abs() < 12.0,
            "grid drifted {drift:.1} ms by the end at {bpm} BPM"
        );
    }
}

#[test]
fn drum_loop_charts_are_valid_playable_and_on_the_beat() {
    let bpm = 128.0;
    let pcm = drum_loop(bpm, 60.0, SR);
    let sixteenth_ms = 60_000.0 / bpm / 4.0;
    let mut counts = Vec::new();

    for difficulty in [Difficulty::Easy, Difficulty::Normal, Difficulty::Hard] {
        let beatmap = generate(&pcm, SR, difficulty).unwrap();
        let profile = difficulty.profile();
        beatmap.validate().unwrap();
        assert!(
            (f64::from(beatmap.bpm_x100) / 100.0 - bpm).abs() < 0.15,
            "{difficulty:?}: bpm {}",
            beatmap.bpm_x100
        );
        assert_eq!(beatmap.duration_ms, 60_000);

        let times = note_times(&beatmap);
        assert!(times[0] >= 1000.0, "{difficulty:?}: lead-in");
        assert!(
            *times.last().unwrap() <= 59_500.0,
            "{difficulty:?}: lead-out"
        );

        // Every note sits on a real 16th of the source loop (which starts at 500 ms).
        for &t in &times {
            let off_grid = ((t - 500.0) / sixteenth_ms).round() * sixteenth_ms + 500.0 - t;
            assert!(
                off_grid.abs() < 15.0,
                "{difficulty:?}: note at {t} ms is {off_grid:.1} ms off the grid"
            );
        }

        // Spacing between note times.
        for pair in times.windows(2) {
            assert!(
                pair[1] - pair[0] >= profile.min_gap_ms - 1.0,
                "{difficulty:?}: gap {} ms",
                pair[1] - pair[0]
            );
        }

        // No lane repeats faster than the jack gap, and chords are at most two keys.
        let mut last_in_lane = [f64::MIN; 4];
        for note in &beatmap.notes {
            let t = f64::from(note.t_ms);
            assert!(
                t - last_in_lane[note.lane as usize] >= profile.jack_gap_ms - 1.0,
                "{difficulty:?}: jack at {t} ms"
            );
            last_in_lane[note.lane as usize] = t;
        }
        for &t in &times {
            let keys = beatmap
                .notes
                .iter()
                .filter(|n| f64::from(n.t_ms) == t)
                .count();
            assert!(keys <= 2, "{difficulty:?}: {keys}-key chord at {t} ms");
        }

        // Density cap over any 2 s stretch.
        for (i, &t) in times.iter().enumerate() {
            let in_window = times[i..].iter().take_while(|&&u| u < t + 2000.0).count();
            assert!(
                in_window as f64 <= profile.max_nps * 2.0,
                "{difficulty:?}: {in_window} notes in 2 s from {t} ms"
            );
        }

        let lanes_used = (0..4)
            .filter(|&l| beatmap.notes.iter().any(|n| n.lane == l))
            .count();
        assert_eq!(
            lanes_used, 4,
            "{difficulty:?}: all four lanes should be used"
        );
        counts.push(beatmap.notes.len());
    }

    assert!(
        counts[0] >= 80,
        "easy should still have a note on most beats, got {}",
        counts[0]
    );
    assert!(
        counts[0] < counts[1] && counts[1] < counts[2],
        "density should rise with difficulty: {counts:?}"
    );
}

#[test]
fn generation_is_deterministic() {
    let pcm = drum_loop(110.0, 20.0, SR);
    let a = generate(&pcm, SR, Difficulty::Hard).unwrap();
    let b = generate(&pcm, SR, Difficulty::Hard).unwrap();
    assert_eq!(a, b);
    assert_eq!(a.hash(), b.hash());
}

#[test]
fn other_sample_rates_give_the_same_musical_result() {
    let bpm = 128.0;
    let at_48k = generate(&drum_loop(bpm, 30.0, 48_000), 48_000, Difficulty::Normal).unwrap();
    let at_44k = generate(&drum_loop(bpm, 30.0, SR), SR, Difficulty::Normal).unwrap();
    at_48k.validate().unwrap();
    assert!((f64::from(at_48k.bpm_x100) / 100.0 - bpm).abs() < 0.15);
    let (a, b) = (note_times(&at_48k), note_times(&at_44k));
    let close = a
        .iter()
        .filter(|&&t| nearest_distance(&b, t) < 15.0)
        .count();
    assert!(
        close * 10 >= a.len() * 9,
        "only {close} of {} notes match across sample rates",
        a.len()
    );
}

#[test]
fn audio_without_a_steady_beat_still_yields_a_valid_chart() {
    // Clicks at irregular, non-repeating intervals.
    let mut pcm = vec![0f32; 30 * SR as usize];
    let mut noise = Noise(3);
    let mut t = 0.5;
    let mut step = Noise(99);
    while t < 29.0 {
        snare(&mut pcm, SR, t, &mut noise);
        t += 0.31 + f64::from(step.next().abs()) * 0.9;
    }
    let beatmap = generate(&pcm, SR, Difficulty::Normal).unwrap();
    beatmap.validate().unwrap();
    assert_eq!(beatmap.bpm_x100, 0, "no tempo should be claimed");
    assert!(
        beatmap.notes.len() > 20,
        "onsets should still become notes, got {}",
        beatmap.notes.len()
    );
}

#[test]
fn the_first_four_seconds_have_at_most_one_note_per_beat() {
    for bpm in [96.0, 128.0, 174.0] {
        let pcm = drum_loop(bpm, 40.0, SR);
        let beat_ms = 60_000.0 / bpm;
        for difficulty in [Difficulty::Easy, Difficulty::Normal, Difficulty::Hard] {
            let beatmap = generate(&pcm, SR, difficulty).unwrap();
            beatmap.validate().unwrap();
            let first = f64::from(beatmap.notes[0].t_ms);
            let intro_end = first + INTRO_MS;
            let intro: Vec<f64> = beatmap
                .notes
                .iter()
                .map(|n| f64::from(n.t_ms))
                .filter(|&t| t < intro_end)
                .collect();
            let context = format!("{bpm} BPM {difficulty:?}");

            // One key at a time, never faster than the beat (or than 400 ms on fast songs).
            let slowest_allowed = beat_ms.max(INTRO_MIN_GAP_MS) - 2.0;
            for pair in intro.windows(2) {
                assert!(
                    pair[1] - pair[0] >= slowest_allowed,
                    "{context}: intro notes at {} and {} ms are closer than a beat",
                    pair[0],
                    pair[1]
                );
            }
            // The intro is thinner, not empty: the player needs something to follow.
            assert!(
                intro.len() >= 4,
                "{context}: only {} intro notes",
                intro.len()
            );
            // Every beat of the intro has room for at most one note.
            let beats = (INTRO_MS / beat_ms).floor() as usize + 1;
            assert!(
                intro.len() <= beats,
                "{context}: {} notes in {beats} beats",
                intro.len()
            );
        }

        // After the intro a hard chart is as dense as before: the ramp only touches the start.
        let hard = generate(&pcm, SR, Difficulty::Hard).unwrap();
        let first = f64::from(hard.notes[0].t_ms);
        let count = |from: f64, to: f64| {
            hard.notes
                .iter()
                .filter(|n| (from..to).contains(&f64::from(n.t_ms)))
                .count()
        };
        let intro_notes = count(first, first + INTRO_MS);
        let next_notes = count(first + INTRO_MS, first + 2.0 * INTRO_MS);
        assert!(
            next_notes > intro_notes,
            "{bpm} BPM: {next_notes} notes after the intro, {intro_notes} in it"
        );
    }
}

#[test]
fn a_song_without_a_steady_beat_also_starts_gently() {
    // Snare hits at irregular times: no tempo, so a beat is taken to be half a second.
    let mut pcm = vec![0f32; (SR * 20) as usize];
    let mut noise = Noise(7);
    let mut at = 1.2;
    let mut step = 0;
    while at < 19.0 {
        snare(&mut pcm, SR, at, &mut noise);
        at += [0.19, 0.31, 0.23, 0.47, 0.27][step % 5];
        step += 1;
    }
    let beatmap = generate(&pcm, SR, Difficulty::Hard).unwrap();
    let first = f64::from(beatmap.notes[0].t_ms);
    let intro: Vec<f64> = note_times(&beatmap)
        .into_iter()
        .filter(|&t| t < first + INTRO_MS)
        .collect();
    for pair in intro.windows(2) {
        assert!(
            pair[1] - pair[0] >= INTRO_MIN_GAP_MS - 2.0,
            "intro notes at {} and {} ms",
            pair[0],
            pair[1]
        );
    }
    assert_eq!(
        intro.len(),
        beatmap
            .notes
            .iter()
            .filter(|n| f64::from(n.t_ms) < first + INTRO_MS)
            .count(),
        "no chords in the intro"
    );
}
