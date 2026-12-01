//! Unusual inputs: generation must finish quickly and either return a playable chart or a
//! clear error. It must never panic or hang.

mod common;
use beatmint_engine::generate::{MAX_SECONDS, MIN_SECONDS};
use beatmint_engine::{Beatmap, Difficulty, GenerateError, generate};
use common::{Noise, SR, drum_loop, kick, snare};

const ALL: [Difficulty; 3] = [Difficulty::Easy, Difficulty::Normal, Difficulty::Hard];

/// What "playable" means: valid structure, some notes, humanly possible spacing.
fn assert_playable(beatmap: &Beatmap, context: &str) {
    beatmap
        .validate()
        .unwrap_or_else(|e| panic!("{context}: {e}"));
    assert!(!beatmap.notes.is_empty(), "{context}: no notes");
    let profile = beatmap.difficulty.profile();
    let mut last_in_lane = [f64::MIN; 4];
    for note in &beatmap.notes {
        let t = f64::from(note.t_ms);
        assert!(
            t >= 1000.0,
            "{context}: note at {t} ms is inside the lead-in"
        );
        assert!(
            t - last_in_lane[note.lane as usize] >= profile.jack_gap_ms - 1.0,
            "{context}: jack at {t} ms"
        );
        last_in_lane[note.lane as usize] = t;
    }
}

fn bpm(beatmap: &Beatmap) -> f64 {
    f64::from(beatmap.bpm_x100) / 100.0
}

/// True when `found` is the expected tempo or its half/double (all give the same grid).
fn same_pulse(found: f64, expected: f64) -> bool {
    [0.5, 1.0, 2.0]
        .iter()
        .any(|factor| (found / (expected * factor) - 1.0).abs() < 0.01)
}

#[test]
fn silence_is_reported_as_no_beats() {
    for difficulty in ALL {
        let result = generate(&vec![0.0; 30 * SR as usize], SR, difficulty);
        assert_eq!(result, Err(GenerateError::NoBeats));
    }
    let message = GenerateError::NoBeats.to_string();
    assert!(
        message.contains("silent"),
        "message should explain itself: {message}"
    );
}

#[test]
fn very_quiet_music_still_works() {
    // -60 dB: detection is relative to the song's own level, not absolute.
    let pcm: Vec<f32> = drum_loop(120.0, 20.0, SR)
        .iter()
        .map(|s| s * 0.001)
        .collect();
    let beatmap = generate(&pcm, SR, Difficulty::Normal).unwrap();
    assert_playable(&beatmap, "quiet");
    assert!(same_pulse(bpm(&beatmap), 120.0), "bpm {}", bpm(&beatmap));
}

#[test]
fn too_short_audio_gets_a_clear_error() {
    for samples in [0, 10, 3 * SR as usize] {
        let result = generate(&vec![0.1; samples], SR, Difficulty::Normal);
        assert!(
            matches!(result, Err(GenerateError::TooShort { .. })),
            "{samples} samples: {result:?}"
        );
    }
    let message = generate(&vec![0.1; 3 * SR as usize], SR, Difficulty::Normal)
        .unwrap_err()
        .to_string();
    assert!(
        message.contains("3.0 s") && message.contains("at least 5 s"),
        "{message}"
    );
    assert_eq!(MIN_SECONDS, 5.0);
}

#[test]
fn eight_second_song_is_playable() {
    let pcm = drum_loop(128.0, 8.0, SR);
    for difficulty in ALL {
        let beatmap = generate(&pcm, SR, difficulty).unwrap();
        assert_playable(&beatmap, &format!("8 s {difficulty:?}"));
        assert_eq!(beatmap.duration_ms, 8000);
    }
}

#[test]
fn five_minute_song_is_playable_and_fast_enough() {
    let pcm = drum_loop(128.0, 300.0, SR);
    let started = std::time::Instant::now();
    let beatmap = generate(&pcm, SR, Difficulty::Hard).unwrap();
    let elapsed = started.elapsed();
    println!(
        "5-minute song: {} notes generated in {elapsed:.0?}",
        beatmap.notes.len()
    );
    assert_playable(&beatmap, "5 min");
    assert!(same_pulse(bpm(&beatmap), 128.0));
    // The chart must reach the end of the song, not thin out as it goes.
    let last_minute = beatmap.notes.iter().filter(|n| n.t_ms >= 240_000).count();
    assert!(
        last_minute * 6 >= beatmap.notes.len(),
        "only {last_minute} notes in the last minute"
    );
    // The tempo grid must still be on the beat near the end (16ths of 128 BPM, loop starts at 500 ms).
    let sixteenth = 60_000.0 / 128.0 / 4.0;
    for note in beatmap.notes.iter().filter(|n| n.t_ms >= 290_000) {
        let t = f64::from(note.t_ms);
        let off = ((t - 500.0) / sixteenth).round() * sixteenth + 500.0 - t;
        assert!(
            off.abs() < 20.0,
            "note at {t} ms is {off:.1} ms off the grid after 5 minutes"
        );
    }
    // Unoptimised test build; release and WASM are far faster. This only guards against a hang.
    assert!(elapsed.as_secs() < 60, "took {elapsed:?}");
}

#[test]
fn over_long_audio_gets_a_clear_error() {
    let samples = ((MAX_SECONDS + 1.0) * 8000.0) as usize;
    let result = generate(&vec![0.0; samples], 8000, Difficulty::Easy);
    assert!(
        matches!(result, Err(GenerateError::TooLong { .. })),
        "{result:?}"
    );
    assert!(result.unwrap_err().to_string().contains("limit is 600 s"));
}

#[test]
fn common_sample_rates_all_find_the_same_song() {
    for rate in [22_050, 44_100, 48_000, 96_000] {
        let beatmap = generate(&drum_loop(128.0, 30.0, rate), rate, Difficulty::Normal).unwrap();
        assert_playable(&beatmap, &format!("{rate} Hz"));
        assert!(
            same_pulse(bpm(&beatmap), 128.0),
            "{rate} Hz: bpm {}",
            bpm(&beatmap)
        );
        assert_eq!(beatmap.duration_ms, 30_000, "{rate} Hz");
        assert!(
            (90..=150).contains(&beatmap.notes.len()),
            "{rate} Hz: {} notes",
            beatmap.notes.len()
        );
    }
}

#[test]
fn unsupported_sample_rates_are_rejected_not_computed() {
    for rate in [0, 1, 4000, 400_000] {
        let result = generate(&vec![0.5; 100_000], rate, Difficulty::Normal);
        assert_eq!(result, Err(GenerateError::SampleRate(rate)));
    }
    assert!(
        GenerateError::SampleRate(4000)
            .to_string()
            .contains("4000 Hz is not supported")
    );
}

#[test]
fn nan_and_infinite_samples_are_rejected() {
    for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
        let mut pcm = drum_loop(120.0, 10.0, SR);
        pcm[SR as usize * 5] = bad;
        assert_eq!(
            generate(&pcm, SR, Difficulty::Normal),
            Err(GenerateError::NotFinite)
        );
    }
}

#[test]
fn hard_clipped_audio_still_finds_the_beat() {
    let pcm: Vec<f32> = drum_loop(128.0, 30.0, SR)
        .iter()
        .map(|s| (s * 12.0).clamp(-1.0, 1.0))
        .collect();
    let clipped = pcm.iter().filter(|s| s.abs() >= 1.0).count();
    assert!(
        clipped > pcm.len() / 50,
        "fixture should really be clipping, {clipped} samples"
    );
    let beatmap = generate(&pcm, SR, Difficulty::Normal).unwrap();
    assert_playable(&beatmap, "clipped");
    assert!(same_pulse(bpm(&beatmap), 128.0), "bpm {}", bpm(&beatmap));
}

#[test]
fn samples_beyond_full_scale_do_not_break_anything() {
    let pcm: Vec<f32> = drum_loop(128.0, 15.0, SR)
        .iter()
        .map(|s| s * 50.0)
        .collect();
    assert_playable(
        &generate(&pcm, SR, Difficulty::Hard).unwrap(),
        "over full scale",
    );
}

#[test]
fn very_slow_and_very_fast_songs_get_a_usable_grid() {
    for tempo in [60.0, 66.0, 200.0, 220.0, 240.0] {
        let pcm = drum_loop(tempo, 40.0, SR);
        let sixteenth = 60_000.0 / tempo / 4.0;
        for difficulty in ALL {
            let beatmap = generate(&pcm, SR, difficulty).unwrap();
            let context = format!("{tempo} BPM {difficulty:?}");
            assert_playable(&beatmap, &context);
            assert!(
                same_pulse(bpm(&beatmap), tempo),
                "{context}: found {} BPM",
                bpm(&beatmap)
            );
            for note in &beatmap.notes {
                let t = f64::from(note.t_ms);
                let off = ((t - 500.0) / sixteenth).round() * sixteenth + 500.0 - t;
                assert!(
                    off.abs() < 20.0,
                    "{context}: note at {t} ms is {off:.1} ms off the beat"
                );
            }
            let per_second = beatmap.notes.len() as f64 / 40.0;
            assert!(
                per_second >= 0.8,
                "{context}: only {per_second:.2} notes per second"
            );
        }
    }
}

/// 30 s at 100 BPM, then 30 s at 140 BPM, with kick on the beat and snare on the off-beat.
fn tempo_change_song() -> (Vec<f32>, Vec<f64>) {
    let mut pcm = vec![0f32; 60 * SR as usize];
    let mut noise = Noise(5);
    let mut hits = Vec::new();
    let mut t = 0.5;
    let mut eighth = 0u32;
    while t < 59.5 {
        if eighth.is_multiple_of(2) {
            kick(&mut pcm, SR, t);
        } else {
            snare(&mut pcm, SR, t, &mut noise);
        }
        hits.push(t * 1000.0);
        t += 60.0 / if t < 30.0 { 100.0 } else { 140.0 } / 2.0;
        eighth += 1;
    }
    (pcm, hits)
}

#[test]
fn mid_song_tempo_change_keeps_both_halves_playable_and_on_the_music() {
    let (pcm, hits) = tempo_change_song();
    for difficulty in [Difficulty::Normal, Difficulty::Hard] {
        let beatmap = generate(&pcm, SR, difficulty).unwrap();
        assert_playable(&beatmap, &format!("tempo change {difficulty:?}"));

        let first_half = beatmap.notes.iter().filter(|n| n.t_ms < 30_000).count();
        let second_half = beatmap.notes.len() - first_half;
        assert!(
            first_half >= 40 && second_half >= 40,
            "{difficulty:?}: halves have {first_half} and {second_half} notes"
        );

        // Notes must sit on real hits in both sections, not on a grid that only fits one of them.
        let on_music = beatmap
            .notes
            .iter()
            .filter(|n| hits.iter().any(|h| (h - f64::from(n.t_ms)).abs() <= 25.0))
            .count();
        assert!(
            on_music * 100 >= beatmap.notes.len() * 95,
            "{difficulty:?}: only {on_music} of {} notes are on a real hit",
            beatmap.notes.len()
        );
    }
}
