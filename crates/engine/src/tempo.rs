//! Tempo and beat-phase estimation from the onset list.
//!
//! The onset train is treated as a signal and probed at the beat frequency and its 2nd and
//! 4th harmonics (8th and 16th notes). The candidate tempo whose grid the onsets line up
//! with best wins; the phase of that response gives the position of the grid.

use crate::onset::Onset;
use std::f64::consts::TAU;

const MIN_BPM: f64 = 70.0;
const MAX_BPM: f64 = 180.0;
const HARMONICS: [f64; 3] = [1.0, 2.0, 4.0];
/// Below these the onsets do not follow a steady grid well enough to snap to it.
const MIN_CONFIDENCE: f64 = 0.15;
const MIN_CONTRAST: f64 = 4.0;
const STRONG_ONSETS_PER_SECOND: f64 = 4.0;
/// The tempos a detector confuses with the real one: twice, half, and the two a dotted
/// rhythm suggests. A song asked for at 84 BPM whose eighth notes are loud reads as 168.
const RELATED: [f64; 4] = [2.0, 0.5, 1.5, 2.0 / 3.0];
/// How far from such a ratio the detected tempo may be and still count as that confusion.
const RELATED_TOLERANCE: f64 = 0.08;

#[derive(Clone, Copy, Debug)]
pub struct Tempo {
    /// Length of one beat in milliseconds.
    pub period_ms: f64,
    /// Time of a beat, in `0..period_ms`.
    pub offset_ms: f64,
    /// 0..=1: how tightly onsets sit on the grid.
    pub confidence: f64,
    /// How much better this grid fits than a typical wrong tempo. Unrelated onsets score
    /// about 2; music with a steady pulse scores well above 4.
    pub contrast: f64,
}

impl Tempo {
    /// Whether the onsets follow this grid well enough to snap notes to it.
    pub fn is_steady(&self) -> bool {
        self.confidence >= MIN_CONFIDENCE && self.contrast >= MIN_CONTRAST
    }

    pub fn bpm(&self) -> f64 {
        60_000.0 / self.period_ms
    }
}

/// Weighted response of the onset train at `cycles_per_ms`: (magnitude, phase).
fn probe(onsets: &[(f64, f64)], cycles_per_ms: f64) -> (f64, f64) {
    let (mut re, mut im) = (0.0, 0.0);
    for &(t, w) in onsets {
        let angle = TAU * cycles_per_ms * t;
        re += w * angle.cos();
        im -= w * angle.sin();
    }
    (re.hypot(im), im.atan2(re))
}

/// Mean response over the beat harmonics, 0..=1.
fn alignment(onsets: &[(f64, f64)], total_weight: f64, period_ms: f64) -> f64 {
    HARMONICS
        .iter()
        .map(|h| probe(onsets, h / period_ms).0)
        .sum::<f64>()
        / (HARMONICS.len() as f64 * total_weight)
}

/// Mild preference for tempos near 120 BPM, to settle half/double-time ties.
fn prior(bpm: f64) -> f64 {
    let octaves = (bpm / 120.0).log2();
    (-0.5 * octaves * octaves).exp()
}

fn refine(onsets: &[(f64, f64)], total_weight: f64, bpm: f64) -> (f64, f64) {
    let mut best = (bpm, alignment(onsets, total_weight, 60_000.0 / bpm));
    let mut step = 0.05;
    while step > 0.0005 {
        for candidate in [best.0 - step, best.0 + step] {
            let score = alignment(onsets, total_weight, 60_000.0 / candidate);
            if score > best.1 {
                best = (candidate, score);
            }
        }
        step /= 2.0;
    }
    best
}

/// Picks which 16th-note position is the beat, favouring strong, bass-heavy onsets.
/// Returns (offset, share of beat positions that carry an onset).
fn beat_phase(onsets: &[Onset], period_ms: f64, sixteenth_phase_ms: f64) -> (f64, f64) {
    let step = period_ms / 4.0;
    let tolerance = (period_ms / 8.0).min(40.0);
    let first = onsets.first().map_or(0.0, |o| o.t_ms);
    let last = onsets.last().map_or(0.0, |o| o.t_ms);

    let mut best = (0.0, f64::MIN, 0.0);
    for j in 0..4 {
        let offset = (sixteenth_phase_ms + j as f64 * step).rem_euclid(period_ms);
        let mut weight = 0.0;
        let mut beats_hit = std::collections::BTreeSet::new();
        for onset in onsets {
            let beat = ((onset.t_ms - offset) / period_ms).round();
            if (onset.t_ms - (offset + beat * period_ms)).abs() <= tolerance {
                let band_total: f32 = onset.bands.iter().sum();
                let bass = if band_total > 0.0 {
                    onset.bands[0] / band_total
                } else {
                    0.0
                };
                weight += f64::from(onset.strength) * (1.0 + f64::from(bass));
                beats_hit.insert(beat as i64);
            }
        }
        let beats_in_span = ((last - first) / period_ms).floor() + 1.0;
        let fill = (beats_hit.len() as f64 / beats_in_span).min(1.0);
        if weight > best.1 {
            best = (offset, weight, fill);
        }
    }
    (best.0, best.2)
}

/// Best-fitting tempo grid, or `None` when there are too few onsets. Check
/// [`Tempo::is_steady`] before relying on it.
pub fn estimate(onsets: &[Onset]) -> Option<Tempo> {
    estimate_near(onsets, None)
}

/// The tempo `detected` should have been, when it is close to 2, 1/2, 3/2 or 2/3 of the
/// tempo the song was asked for. `None` when it is near the asked tempo already, or
/// unrelated to it.
pub fn related_tempo(detected_bpm: f64, asked_bpm: f64) -> Option<f64> {
    if !(detected_bpm > 0.0 && asked_bpm > 0.0) {
        return None;
    }
    RELATED
        .into_iter()
        .find(|ratio| (detected_bpm / (asked_bpm * ratio) - 1.0).abs() <= RELATED_TOLERANCE)
        .map(|ratio| detected_bpm / ratio)
}

/// Like [`estimate`], knowing the tempo the song was asked for. When the best-fitting grid
/// is twice, half, 3/2 or 2/3 of that (within 8%), the grid near the asked tempo is used
/// instead, as long as the onsets follow it steadily too. Without `asked_bpm`, or when the
/// detected tempo is unrelated to it, this is exactly [`estimate`].
pub fn estimate_near(onsets: &[Onset], asked_bpm: Option<f64>) -> Option<Tempo> {
    if onsets.len() < 8 {
        return None;
    }
    // Only the clearest hits vote on the tempo: weak onsets are often off-grid ornaments.
    let span_s = (onsets[onsets.len() - 1].t_ms - onsets[0].t_ms) / 1000.0;
    let voters = ((span_s * STRONG_ONSETS_PER_SECOND) as usize).clamp(8, onsets.len());
    let mut by_strength: Vec<&Onset> = onsets.iter().collect();
    by_strength.sort_by(|a, b| {
        b.strength
            .total_cmp(&a.strength)
            .then(a.t_ms.total_cmp(&b.t_ms))
    });
    let weighted: Vec<(f64, f64)> = by_strength[..voters]
        .iter()
        .map(|o| (o.t_ms, f64::from(o.strength.max(0.0))))
        .collect();
    let total_weight: f64 = weighted.iter().map(|&(_, w)| w).sum();
    if total_weight <= 0.0 {
        return None;
    }

    let mut fits: Vec<f64> = Vec::new();
    let mut coarse = (MIN_BPM, f64::MIN);
    let mut bpm = MIN_BPM;
    while bpm <= MAX_BPM {
        let fit = alignment(&weighted, total_weight, 60_000.0 / bpm);
        fits.push(fit);
        if fit * prior(bpm) > coarse.1 {
            coarse = (bpm, fit * prior(bpm));
        }
        bpm += 0.1;
    }
    // How well a typical (wrong) tempo fits, as the baseline for `contrast`.
    fits.sort_by(f64::total_cmp);
    let typical = fits[fits.len() / 2].max(1e-9);

    // The winner may be half or double the felt tempo. Compare the octave neighbours,
    // penalising grids where many beats are empty.
    let grid_at = |candidate: f64| {
        let (bpm, confidence) = refine(&weighted, total_weight, candidate);
        let period_ms = 60_000.0 / bpm;
        let (_, phase) = probe(&weighted, 4.0 / period_ms);
        let sixteenth_phase = (-phase / TAU * (period_ms / 4.0)).rem_euclid(period_ms / 4.0);
        let (offset_ms, fill) = beat_phase(onsets, period_ms, sixteenth_phase);
        let score = confidence * prior(bpm) * (0.5 + 0.5 * fill);
        let tempo = Tempo {
            period_ms,
            offset_ms,
            confidence,
            contrast: confidence / typical,
        };
        (tempo, score)
    };
    let mut best: Option<(Tempo, f64)> = None;
    for factor in [0.5, 1.0, 2.0] {
        let candidate = coarse.0 * factor;
        if !(MIN_BPM..=MAX_BPM).contains(&candidate) {
            continue;
        }
        let (tempo, score) = grid_at(candidate);
        if best.as_ref().is_none_or(|(_, s)| score > *s) {
            best = Some((tempo, score));
        }
    }
    let detected = best.map(|(tempo, _)| tempo)?;

    // The song was asked for at a tempo this one is a simple multiple of: the detector
    // locked on to the eighth notes, the half-time backbeat or a dotted figure. Look for
    // the grid near what was asked: the best fit within 2.5% of the expected tempo.
    if let Some(expected) = asked_bpm.and_then(|asked| related_tempo(detected.bpm(), asked)) {
        let mut near = (expected, f64::MIN);
        let mut bpm = expected * 0.975;
        while bpm <= expected * 1.025 {
            let fit = alignment(&weighted, total_weight, 60_000.0 / bpm);
            if fit > near.1 {
                near = (bpm, fit);
            }
            bpm += 0.1;
        }
        let (corrected, _) = grid_at(near.0);
        if corrected.is_steady() {
            return Some(corrected);
        }
    }
    Some(detected)
}
