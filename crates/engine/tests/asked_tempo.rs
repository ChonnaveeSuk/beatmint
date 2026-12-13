//! A song made from a prompt was asked for at a known tempo. When the detector locks on to
//! twice, half, 3/2 or 2/3 of it, the chart is built on the grid near the asked tempo.
//!
//! `fixtures/lofi-rain-84bpm.mp3` is a real song from ElevenLabs Music (13 Dec 2026), made
//! from a brief that asked for "steady 84 BPM". Its loudest hits are 357 ms apart, the
//! eighth notes of 84 BPM, and the engine alone reads it as 168.0 BPM.
//! Decoding it needs ffmpeg (or `FFMPEG=/path/to/ffmpeg`), as the server does.

mod common;

use beatmint_engine::tempo::related_tempo;
use beatmint_engine::{Beatmap, Difficulty, generate, generate_asked};
use common::{SR, click_track};
use std::process::Command;

fn lofi_rain() -> Vec<f32> {
    let path = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/tests/fixtures/lofi-rain-84bpm.mp3"
    );
    let ffmpeg = std::env::var("FFMPEG")
        .ok()
        .filter(|v| !v.trim().is_empty());
    let decoded = Command::new(ffmpeg.as_deref().unwrap_or("ffmpeg"))
        .args(["-v", "error", "-i", path, "-f", "f32le", "-ac", "1", "-ar"])
        .arg(SR.to_string())
        .arg("-")
        .output()
        .expect("ffmpeg is needed to decode the fixture");
    assert!(decoded.status.success(), "ffmpeg could not read {path}");
    decoded
        .stdout
        .as_chunks::<4>()
        .0
        .iter()
        .map(|b| f32::from_le_bytes(*b))
        .collect()
}

fn bpm(beatmap: &Beatmap) -> f64 {
    f64::from(beatmap.bpm_x100) / 100.0
}

/// Share of the notes that sit within 35 ms of a 16th-note position of the beatmap's grid.
fn on_grid(beatmap: &Beatmap) -> f64 {
    let step = 60_000.0 / bpm(beatmap) / 4.0;
    let on = beatmap
        .notes
        .iter()
        .filter(|note| {
            let from_grid = (f64::from(note.t_ms) - f64::from(beatmap.offset_ms)).rem_euclid(step);
            from_grid.min(step - from_grid) <= 35.0
        })
        .count();
    on as f64 / beatmap.notes.len() as f64
}

#[test]
fn the_real_lofi_song_reads_as_168_alone_and_as_84_when_84_was_asked_for() {
    let pcm = lofi_rain();
    assert!((44.0..46.0).contains(&(pcm.len() as f64 / f64::from(SR))));

    let alone = generate(&pcm, SR, Difficulty::Easy).unwrap();
    assert!((bpm(&alone) - 168.0).abs() < 0.5, "alone: {}", bpm(&alone));

    let asked = generate_asked(&pcm, SR, Difficulty::Easy, false, Some(84.0)).unwrap();
    assert!(
        (bpm(&asked) - 84.0).abs() < 0.5,
        "asked for 84: {}",
        bpm(&asked)
    );
    asked.validate().unwrap();
    // The notes were placed again on the slower grid, not just relabelled.
    assert_ne!(asked.notes, alone.notes);
    assert!(asked.notes.len() >= 40, "{} notes", asked.notes.len());
    assert!(
        on_grid(&asked) > 0.9,
        "{:.2} of the notes on the grid",
        on_grid(&asked)
    );

    // A boss level and the other difficulties get the same tempo.
    for difficulty in [Difficulty::Normal, Difficulty::Hard] {
        let boss = generate_asked(&pcm, SR, difficulty, true, Some(84.0)).unwrap();
        assert!(
            (bpm(&boss) - 84.0).abs() < 0.5,
            "{difficulty:?}: {}",
            bpm(&boss)
        );
    }
}

#[test]
fn a_tempo_unrelated_to_what_was_asked_for_and_no_asked_tempo_change_nothing() {
    let pcm = lofi_rain();
    let alone = generate(&pcm, SR, Difficulty::Normal).unwrap();
    for asked in [
        None,
        Some(168.0),
        Some(170.0),
        Some(100.0),
        Some(120.0),
        Some(0.0),
    ] {
        let same = generate_asked(&pcm, SR, Difficulty::Normal, false, asked).unwrap();
        assert_eq!(same, alone, "asked for {asked:?}");
    }
}

#[test]
fn a_grid_near_the_asked_tempo_that_the_song_does_not_follow_is_not_forced_on_it() {
    // Clicks at 140 BPM, "asked for" at 92: 140 is close to 3/2 of 92, but nothing in
    // this audio lies on a 93 BPM grid, so the detected tempo stays.
    let (pcm, _) = click_track(140.0, 0.5, 30.0, SR);
    let alone = generate(&pcm, SR, Difficulty::Normal).unwrap();
    let asked = generate_asked(&pcm, SR, Difficulty::Normal, false, Some(92.0)).unwrap();
    assert!((bpm(&alone) - 140.0).abs() < 0.5);
    assert_eq!(asked, alone);
    // The same clicks asked for at 70 really are on a 70 BPM grid (every other click).
    let half = generate_asked(&pcm, SR, Difficulty::Normal, false, Some(70.0)).unwrap();
    assert!((bpm(&half) - 70.0).abs() < 0.5, "{}", bpm(&half));
}

#[test]
fn only_double_half_and_the_dotted_ratios_within_eight_percent_count_as_related() {
    let near = |detected: f64, asked: f64| related_tempo(detected, asked).map(|bpm| bpm.round());
    assert_eq!(near(168.0, 84.0), Some(84.0));
    assert_eq!(near(84.0, 168.0), Some(168.0));
    // The pair seen before: 140 detected for a song asked for at 92, and the reverse.
    assert_eq!(near(140.0, 92.0), Some(93.0));
    assert_eq!(near(92.0, 140.0), Some(138.0));
    // 8% either side of the ratio, and no further.
    assert_eq!(near(84.0 * 2.0 * 1.079, 84.0), Some(91.0));
    assert_eq!(near(84.0 * 2.0 * 1.09, 84.0), None);
    assert_eq!(near(84.0 * 2.0 * 0.921, 84.0), Some(77.0));
    assert_eq!(near(84.0 * 2.0 * 0.91, 84.0), None);
    // Already right, or simply different.
    assert_eq!(near(84.0, 84.0), None);
    assert_eq!(near(128.0, 132.0), None);
    assert_eq!(near(100.0, 84.0), None);
    assert_eq!(near(120.0, 0.0), None);
}
