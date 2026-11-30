//! Turns detected onsets into a playable 4-lane chart.

use crate::beatmap::{Beatmap, Difficulty, FORMAT, LANES, Note};
use crate::onset::{BANDS, Onset, pick_onsets, spectral_flux};
use crate::tempo::{Tempo, estimate};

/// Time the player gets before the first note and after the last one.
const LEAD_IN_MS: f64 = 1000.0;
const LEAD_OUT_MS: f64 = 500.0;

pub struct Profile {
    /// Grid slots per beat that notes may land on.
    pub subdivisions: u32,
    /// Minimum time between any two note times.
    pub min_gap_ms: f64,
    /// Minimum time between two notes in the same lane.
    pub jack_gap_ms: f64,
    /// Maximum average notes per second over any 2 s stretch.
    pub max_nps: f64,
    /// Share of on-beat notes that may become two-key chords.
    pub chord_share: f64,
}

impl Difficulty {
    pub fn profile(self) -> Profile {
        match self {
            Difficulty::Easy => Profile {
                subdivisions: 1,
                min_gap_ms: 300.0,
                jack_gap_ms: 300.0,
                max_nps: 2.5,
                chord_share: 0.0,
            },
            Difficulty::Normal => Profile {
                subdivisions: 2,
                min_gap_ms: 180.0,
                jack_gap_ms: 240.0,
                max_nps: 4.5,
                chord_share: 0.08,
            },
            Difficulty::Hard => Profile {
                subdivisions: 4,
                min_gap_ms: 100.0,
                jack_gap_ms: 180.0,
                max_nps: 7.0,
                chord_share: 0.15,
            },
        }
    }
}

#[derive(Clone, Copy)]
struct Candidate {
    t_ms: f64,
    strength: f32,
    bands: [f32; BANDS],
    /// Beat number when a tempo grid is known, used to vary the lane layout over time.
    beat: i64,
    on_beat: bool,
}

/// Snaps onsets to the tempo grid. Onsets that fall between grid slots are dropped, and
/// onsets sharing a slot are merged.
fn snap_to_grid(onsets: &[Onset], tempo: &Tempo, subdivisions: u32) -> Vec<Candidate> {
    let step = tempo.period_ms / f64::from(subdivisions);
    let tolerance = (step * 0.3).min(45.0);
    let mut slots: std::collections::BTreeMap<i64, Candidate> = Default::default();
    for onset in onsets {
        let slot = ((onset.t_ms - tempo.offset_ms) / step).round() as i64;
        let t_ms = tempo.offset_ms + slot as f64 * step;
        if (onset.t_ms - t_ms).abs() > tolerance {
            continue;
        }
        let position = slot.rem_euclid(i64::from(subdivisions));
        // Metrically strong slots survive density culling more easily.
        let emphasis = if subdivisions == 1 {
            1.0
        } else if position == 0 {
            1.5
        } else if position * 2 == i64::from(subdivisions) {
            1.2
        } else {
            1.0
        };
        let entry = slots.entry(slot).or_insert(Candidate {
            t_ms,
            strength: 0.0,
            bands: [0.0; BANDS],
            beat: slot.div_euclid(i64::from(subdivisions)),
            on_beat: position == 0,
        });
        entry.strength += onset.strength * emphasis;
        for (sum, v) in entry.bands.iter_mut().zip(onset.bands) {
            *sum += v;
        }
    }
    slots.into_values().collect()
}

fn unsnapped(onsets: &[Onset]) -> Vec<Candidate> {
    onsets
        .iter()
        .map(|o| Candidate {
            t_ms: o.t_ms,
            strength: o.strength,
            bands: o.bands,
            beat: (o.t_ms / 500.0) as i64,
            on_beat: false,
        })
        .collect()
}

/// Keeps the strongest candidates that respect the minimum gap and the density cap.
fn thin(mut candidates: Vec<Candidate>, profile: &Profile, duration_ms: f64) -> Vec<Candidate> {
    candidates.retain(|c| c.t_ms >= LEAD_IN_MS && c.t_ms <= duration_ms - LEAD_OUT_MS);
    candidates.sort_by(|a, b| {
        b.strength
            .total_cmp(&a.strength)
            .then(a.t_ms.total_cmp(&b.t_ms))
    });

    let window_ms = 2000.0;
    let window_cap = (profile.max_nps * window_ms / 1000.0).floor() as usize;
    let mut kept: Vec<Candidate> = Vec::new();
    for candidate in candidates {
        let at = kept.partition_point(|k| k.t_ms < candidate.t_ms);
        let too_close = [at.checked_sub(1), Some(at)]
            .into_iter()
            .flatten()
            .filter_map(|i| kept.get(i))
            .any(|k| (k.t_ms - candidate.t_ms).abs() < profile.min_gap_ms - 0.5);
        if too_close {
            continue;
        }
        // Adding this note must not push any window that contains it over the cap.
        let from = kept.partition_point(|k| k.t_ms <= candidate.t_ms - window_ms);
        let to = kept.partition_point(|k| k.t_ms < candidate.t_ms + window_ms);
        let nearby = &kept[from..to];
        let crowded = (0..=at - from).any(|first| {
            let start = nearby
                .get(first)
                .map_or(candidate.t_ms, |k| k.t_ms.min(candidate.t_ms));
            let in_window = nearby[first..]
                .iter()
                .take_while(|k| k.t_ms < start + window_ms)
                .count();
            in_window + 1 > window_cap
        });
        if crowded {
            continue;
        }
        kept.insert(at, candidate);
    }
    kept
}

/// Chooses which notes become two-key chords: strong on-beat hits with both bass and
/// treble energy, and enough room around them to stay playable.
fn mark_chords(notes: &[Candidate], profile: &Profile) -> Vec<bool> {
    let mut chords = vec![false; notes.len()];
    if profile.chord_share <= 0.0 || notes.is_empty() {
        return chords;
    }
    let mut band_mean = [0f32; BANDS];
    for note in notes {
        for (sum, v) in band_mean.iter_mut().zip(note.bands) {
            *sum += v / notes.len() as f32;
        }
    }
    let mut eligible: Vec<usize> = (0..notes.len())
        .filter(|&i| {
            let n = &notes[i];
            let roomy_before = i == 0 || n.t_ms - notes[i - 1].t_ms >= profile.jack_gap_ms;
            let roomy_after =
                i + 1 == notes.len() || notes[i + 1].t_ms - n.t_ms >= profile.jack_gap_ms;
            let full_range = n.bands[0] > band_mean[0]
                && (n.bands[2] > band_mean[2] || n.bands[3] > band_mean[3]);
            n.on_beat && roomy_before && roomy_after && full_range
        })
        .collect();
    eligible.sort_by(|&a, &b| {
        notes[b]
            .strength
            .total_cmp(&notes[a].strength)
            .then(a.cmp(&b))
    });
    let on_beat = notes.iter().filter(|n| n.on_beat).count();
    let budget = (on_beat as f64 * profile.chord_share).round() as usize;
    for &i in eligible.iter().take(budget) {
        chords[i] = true;
    }
    chords
}

/// Assigns lanes. The loudest frequency band suggests a lane, fast runs walk across the
/// lanes like a staircase, and no lane repeats faster than the jack gap.
fn assign_lanes(notes: &[Candidate], chords: &[bool], profile: &Profile) -> Vec<Note> {
    let lanes = LANES as usize;
    let mut band_mean = [1e-9f32; BANDS];
    for note in notes {
        for (sum, v) in band_mean.iter_mut().zip(note.bands) {
            *sum += v / notes.len() as f32;
        }
    }

    let mut out = Vec::with_capacity(notes.len());
    let mut lane_free_at = [f64::MIN; LANES as usize];
    let mut last: Option<(f64, usize)> = None;
    let mut direction: isize = 1;
    let run_gap_ms = profile.jack_gap_ms.max(260.0);

    for (i, note) in notes.iter().enumerate() {
        let band = (0..BANDS)
            .max_by(|&a, &b| {
                (note.bands[a] / band_mean[a])
                    .total_cmp(&(note.bands[b] / band_mean[b]))
                    .then(b.cmp(&a))
            })
            .unwrap_or(0);

        let wanted = match last {
            Some((t, lane)) if note.t_ms - t < run_gap_ms => {
                if lane as isize + direction < 0 || lane as isize + direction >= lanes as isize {
                    direction = -direction;
                }
                (lane as isize + direction) as usize
            }
            // Mirror the band→lane layout every 8 beats so one hand does not carry the kick all song.
            _ if note.beat.div_euclid(8) % 2 != 0 => lanes - 1 - band,
            _ => band,
        };

        let free = |lane: usize, lane_free_at: &[f64; LANES as usize]| {
            note.t_ms >= lane_free_at[lane] - 0.5
        };
        // Nearest free lane to the wanted one, trying the current direction first.
        let pick = |lane_free_at: &[f64; LANES as usize], wanted: usize, taken: Option<usize>| {
            (0..lanes as isize)
                .flat_map(|d| {
                    [
                        wanted as isize + d * direction,
                        wanted as isize - d * direction,
                    ]
                })
                .filter(|&l| l >= 0 && l < lanes as isize)
                .map(|l| l as usize)
                .find(|&l| Some(l) != taken && free(l, lane_free_at))
        };

        let Some(lane) = pick(&lane_free_at, wanted, None) else {
            continue;
        };
        let t_ms = note.t_ms.round() as u32;
        out.push(Note {
            t_ms,
            lane: lane as u8,
        });
        lane_free_at[lane] = note.t_ms + profile.jack_gap_ms;

        if chords[i]
            && let Some(second) = pick(&lane_free_at, (lane + 2) % lanes, Some(lane))
        {
            out.push(Note {
                t_ms,
                lane: second as u8,
            });
            lane_free_at[second] = note.t_ms + profile.jack_gap_ms;
        }
        last = Some((note.t_ms, lane));
    }

    out.sort();
    out.dedup();
    out
}

/// Builds a beatmap from mono PCM samples.
pub fn generate(pcm: &[f32], sample_rate: u32, difficulty: Difficulty) -> Beatmap {
    let duration_ms = pcm.len() as f64 * 1000.0 / f64::from(sample_rate.max(1));
    let profile = difficulty.profile();

    let onsets = pick_onsets(&spectral_flux(pcm, sample_rate));
    let tempo = estimate(&onsets).filter(Tempo::is_steady);
    let candidates = match &tempo {
        Some(tempo) => snap_to_grid(&onsets, tempo, profile.subdivisions),
        None => unsnapped(&onsets),
    };
    let selected = thin(candidates, &profile, duration_ms);
    let chords = mark_chords(&selected, &profile);
    let notes = assign_lanes(&selected, &chords, &profile);

    Beatmap {
        format: FORMAT,
        difficulty,
        bpm_x100: tempo.map_or(0, |t| (t.bpm() * 100.0).round() as u32),
        offset_ms: tempo.map_or(0, |t| t.offset_ms.round() as u32),
        duration_ms: duration_ms.round() as u32,
        notes,
    }
}
