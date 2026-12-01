//! Onset detection: short-time spectrum → log-compressed spectral flux in four frequency
//! bands → adaptive peak picking.

use rustfft::{FftPlanner, num_complex::Complex32};

pub const BANDS: usize = 4;
/// Band edges: kick/bass · low-mid body · mid/presence · hats and air.
const BAND_EDGES_HZ: [f32; BANDS + 1] = [30.0, 200.0, 800.0, 4000.0, 16000.0];

const MIN_ONSET_GAP_MS: f64 = 50.0;
/// Peaks from different detection functions this close together are one event.
const MERGE_MS: f64 = 30.0;
/// Tunable sensitivity of the peak picker. `just bench` measures these against drum charts.
#[derive(Clone, Copy, Debug)]
pub struct OnsetParams {
    /// A peak must exceed `local mean × rise_ratio + rise_floor` (in units of the song's mean flux).
    pub rise_ratio: f32,
    pub rise_floor: f32,
    /// Peaks seen in a single band count for less than peaks in the full-range flux.
    pub band_peak_weight: f32,
    /// Onsets weaker than this share of the 90th-percentile onset are discarded.
    pub weak_onset_ratio: f32,
}

impl Default for OnsetParams {
    fn default() -> Self {
        OnsetParams {
            rise_ratio: 1.2,
            rise_floor: 0.15,
            band_peak_weight: 0.5,
            weak_onset_ratio: 0.1,
        }
    }
}

pub struct Envelope {
    /// Duration of one frame step in milliseconds.
    pub hop_ms: f64,
    pub total: Vec<f32>,
    pub bands: Vec<[f32; BANDS]>,
}

#[derive(Clone, Copy, Debug)]
pub struct Onset {
    pub t_ms: f64,
    /// How far the flux peak rises above its surroundings (relative to the song's mean flux).
    pub strength: f32,
    pub bands: [f32; BANDS],
}

pub fn spectral_flux(pcm: &[f32], sample_rate: u32) -> Envelope {
    let sr = sample_rate.max(1) as usize;
    let hop = (sr / 100).max(1);
    let win = ((sr as f32 * 0.02) as usize).next_power_of_two().max(64);
    let half = win / 2;

    let window: Vec<f32> = (0..win)
        .map(|i| 0.5 - 0.5 * (2.0 * std::f32::consts::PI * i as f32 / win as f32).cos())
        .collect();
    let bin_hz = sr as f32 / win as f32;
    let band_of: Vec<Option<usize>> = (0..half)
        .map(|k| {
            let hz = k as f32 * bin_hz;
            (0..BANDS).find(|&b| hz >= BAND_EDGES_HZ[b] && hz < BAND_EDGES_HZ[b + 1])
        })
        .collect();

    let fft = FftPlanner::<f32>::new().plan_fft_forward(win);
    let frames = pcm.len() / hop + 1;
    let mut buf = vec![Complex32::default(); win];
    let mut prev = vec![0f32; half];
    let mut total = Vec::with_capacity(frames);
    let mut bands = Vec::with_capacity(frames);
    // A full-scale sine has magnitude win/4 under a Hann window.
    let norm = 4.0 / win as f32;

    for n in 0..frames {
        // Frame n is centred on sample n * hop; the edges are zero-padded.
        let start = (n * hop) as isize - half as isize;
        for (i, slot) in buf.iter_mut().enumerate() {
            let idx = start + i as isize;
            let sample = if idx >= 0 {
                pcm.get(idx as usize).copied().unwrap_or(0.0)
            } else {
                0.0
            };
            *slot = Complex32::new(sample * window[i], 0.0);
        }
        fft.process(&mut buf);

        let mut frame = [0f32; BANDS];
        for k in 0..half {
            let Some(band) = band_of[k] else { continue };
            let level = (1.0 + 100.0 * buf[k].norm() * norm).ln();
            let rise = level - prev[k];
            if rise > 0.0 {
                frame[band] += rise;
            }
            prev[k] = level;
        }
        total.push(frame.iter().sum());
        bands.push(frame);
    }

    Envelope {
        hop_ms: hop as f64 * 1000.0 / sr as f64,
        total,
        bands,
    }
}

/// Peaks of one detection function that rise clearly above their surroundings.
/// Returns (frame, strength); strength is relative to the function's mean.
fn peaks(series: &[f32], hop_ms: f64, params: &OnsetParams) -> Vec<(usize, f32)> {
    let n = series.len();
    let mean = series.iter().sum::<f32>() / n as f32;
    if mean <= 1e-9 {
        return Vec::new();
    }
    let flux: Vec<f32> = series.iter().map(|v| v / mean).collect();
    let mut prefix = vec![0f64; n + 1];
    for i in 0..n {
        prefix[i + 1] = prefix[i] + f64::from(flux[i]);
    }
    let avg_radius = (150.0 / hop_ms).round().max(1.0) as usize;
    let peak_radius = (30.0 / hop_ms).round().max(1.0) as usize;

    let mut found = Vec::new();
    // Frame 0 is skipped: the jump from silence to the first frame is not a musical onset.
    for i in 1..n - 1 {
        let lo = i.saturating_sub(avg_radius);
        let hi = (i + avg_radius + 1).min(n);
        let local = ((prefix[hi] - prefix[lo]) / (hi - lo) as f64) as f32;
        if flux[i] <= local * params.rise_ratio + params.rise_floor {
            continue;
        }
        let before = &flux[i.saturating_sub(peak_radius)..i];
        let after = &flux[i + 1..(i + peak_radius + 1).min(n)];
        if before.iter().any(|&v| v >= flux[i]) || after.iter().any(|&v| v > flux[i]) {
            continue;
        }
        found.push((i, flux[i] - local));
    }
    found
}

/// Finds onsets in the full-range flux and in each band on its own, then merges peaks that
/// are the same event. Looking at bands separately keeps a kick or a hi-hat visible under
/// loud sustained instruments.
pub fn pick_onsets(env: &Envelope) -> Vec<Onset> {
    pick_onsets_with(env, &OnsetParams::default())
}

pub fn pick_onsets_with(env: &Envelope, params: &OnsetParams) -> Vec<Onset> {
    let n = env.total.len();
    if n < 8 {
        return Vec::new();
    }
    let mut all: Vec<(usize, f32)> = peaks(&env.total, env.hop_ms, params);
    for band in 0..BANDS {
        let series: Vec<f32> = env.bands.iter().map(|frame| frame[band]).collect();
        all.extend(
            peaks(&series, env.hop_ms, params)
                .into_iter()
                .map(|(i, s)| (i, s * params.band_peak_weight)),
        );
    }
    all.sort_by(|a, b| a.0.cmp(&b.0).then(b.1.total_cmp(&a.1)));

    let merge_radius = (MERGE_MS / env.hop_ms).round().max(1.0) as usize;
    let mut merged: Vec<(usize, f32, f32)> = Vec::new(); // (frame of strongest peak, its strength, summed strength)
    for (frame, strength) in all {
        match merged.last_mut() {
            Some(last) if frame - last.0 <= merge_radius => {
                if strength > last.1 {
                    (last.0, last.1) = (frame.max(last.0), strength);
                }
                last.2 += strength;
            }
            _ => merged.push((frame, strength, strength)),
        }
    }

    // Drop ripples that are tiny next to the song's clear hits (e.g. noise in a decaying tail).
    let mut strengths: Vec<f32> = merged.iter().map(|m| m.2).collect();
    strengths.sort_by(f32::total_cmp);
    let floor = strengths
        .get(strengths.len() * 9 / 10)
        .copied()
        .unwrap_or(0.0)
        * params.weak_onset_ratio;

    let mut onsets: Vec<Onset> = Vec::new();
    for (i, _, strength) in merged {
        if strength < floor {
            continue;
        }
        let mut band_sum = [0f32; BANDS];
        for frame in &env.bands[i.saturating_sub(1)..(i + 2).min(n)] {
            for (sum, v) in band_sum.iter_mut().zip(frame) {
                *sum += v;
            }
        }
        let onset = Onset {
            t_ms: i as f64 * env.hop_ms,
            strength,
            bands: band_sum,
        };
        match onsets.last_mut() {
            Some(last) if onset.t_ms - last.t_ms < MIN_ONSET_GAP_MS => {
                if onset.strength > last.strength {
                    *last = onset;
                }
            }
            _ => onsets.push(onset),
        }
    }
    onsets
}
