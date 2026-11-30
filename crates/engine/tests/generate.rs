//! End-to-end tests of beatmap generation on synthesised audio with a known tempo.

use beatmint_engine::onset::{pick_onsets, spectral_flux};
use beatmint_engine::tempo::estimate;
use beatmint_engine::{Beatmap, Difficulty, generate};

const SR: u32 = 44_100;

/// Small deterministic noise source so the fixtures are identical on every run.
struct Noise(u32);

impl Noise {
    fn next(&mut self) -> f32 {
        self.0 = self.0.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        (self.0 >> 8) as f32 / (1 << 23) as f32 - 1.0
    }
}

fn add_burst(pcm: &mut [f32], sr: u32, at_s: f64, len_s: f64, mut sample: impl FnMut(f64) -> f32) {
    let start = (at_s * f64::from(sr)).round() as usize;
    let len = (len_s * f64::from(sr)) as usize;
    for i in 0..len {
        if let Some(slot) = pcm.get_mut(start + i) {
            *slot += sample(i as f64 / f64::from(sr));
        }
    }
}

fn kick(pcm: &mut [f32], sr: u32, at_s: f64) {
    add_burst(pcm, sr, at_s, 0.15, |t| {
        let freq = 50.0 + 90.0 * (-t * 30.0).exp();
        (0.9 * (std::f64::consts::TAU * freq * t).sin() * (-t * 22.0).exp()) as f32
    });
}

fn snare(pcm: &mut [f32], sr: u32, at_s: f64, noise: &mut Noise) {
    add_burst(pcm, sr, at_s, 0.12, |t| {
        let body = (std::f64::consts::TAU * 190.0 * t).sin() * 0.3;
        ((body + f64::from(noise.next()) * 0.4) * (-t * 28.0).exp()) as f32
    });
}

fn hat(pcm: &mut [f32], sr: u32, at_s: f64, noise: &mut Noise) {
    let mut prev = 0.0;
    add_burst(pcm, sr, at_s, 0.03, |t| {
        let n = noise.next();
        let high = n - prev; // first difference = crude high-pass
        prev = n;
        high * 0.2 * (-t * 120.0).exp() as f32
    });
}

/// One percussive click per beat, first beat at `first_s`.
fn click_track(bpm: f64, first_s: f64, seconds: f64, sr: u32) -> (Vec<f32>, Vec<f64>) {
    let mut pcm = vec![0f32; (seconds * f64::from(sr)) as usize];
    let mut noise = Noise(7);
    let mut times = Vec::new();
    let mut t = first_s;
    while t < seconds - 0.2 {
        snare(&mut pcm, sr, t, &mut noise);
        times.push(t * 1000.0);
        t += 60.0 / bpm;
    }
    (pcm, times)
}

/// Kick on every beat, snare on beats 2 and 4, hats on 8ths, 16th hats in every 4th bar,
/// over a quiet sustained pad.
fn drum_loop(bpm: f64, seconds: f64, sr: u32) -> Vec<f32> {
    let n = (seconds * f64::from(sr)) as usize;
    let mut pcm: Vec<f32> = (0..n)
        .map(|i| (0.05 * (std::f64::consts::TAU * 220.0 * i as f64 / f64::from(sr)).sin()) as f32)
        .collect();
    let mut noise = Noise(42);
    let beat = 60.0 / bpm;
    let mut sixteenth = 0u32;
    loop {
        let t = 0.5 + f64::from(sixteenth) * beat / 4.0;
        if t > seconds - 0.3 {
            break;
        }
        let in_beat = sixteenth % 4;
        let beat_no = sixteenth / 4;
        let busy_bar = (beat_no / 4) % 4 == 3;
        if in_beat == 0 {
            kick(&mut pcm, sr, t);
            if beat_no % 2 == 1 {
                snare(&mut pcm, sr, t, &mut noise);
            }
        }
        if in_beat.is_multiple_of(2) || busy_bar {
            hat(&mut pcm, sr, t, &mut noise);
        }
        sixteenth += 1;
    }
    pcm
}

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
        let beatmap = generate(&pcm, SR, difficulty);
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
    let a = generate(&pcm, SR, Difficulty::Hard);
    let b = generate(&pcm, SR, Difficulty::Hard);
    assert_eq!(a, b);
    assert_eq!(a.hash(), b.hash());
}

#[test]
fn other_sample_rates_give_the_same_musical_result() {
    let bpm = 128.0;
    let at_48k = generate(&drum_loop(bpm, 30.0, 48_000), 48_000, Difficulty::Normal);
    let at_44k = generate(&drum_loop(bpm, 30.0, SR), SR, Difficulty::Normal);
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
    let beatmap = generate(&pcm, SR, Difficulty::Normal);
    beatmap.validate().unwrap();
    assert_eq!(beatmap.bpm_x100, 0, "no tempo should be claimed");
    assert!(
        beatmap.notes.len() > 20,
        "onsets should still become notes, got {}",
        beatmap.notes.len()
    );
}

#[test]
fn silence_and_tiny_inputs_produce_empty_charts() {
    for pcm in [vec![], vec![0.0; 10], vec![0.0; 5 * SR as usize]] {
        let beatmap = generate(&pcm, SR, Difficulty::Hard);
        beatmap.validate().unwrap();
        assert!(beatmap.notes.is_empty());
    }
}
