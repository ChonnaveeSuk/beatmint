//! Turns detected onsets into a playable 4-lane chart.

use crate::beatmap::{Beatmap, Difficulty, FORMAT, LANES, Note, Section};
use crate::boss::loudest_section;
use crate::onset::{BANDS, Onset, pick_onsets, spectral_flux};
use crate::tempo::{Tempo, estimate, estimate_near};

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

impl Difficulty {
    /// The looser limits inside a boss's rage phase: a finer grid, shorter gaps, more
    /// notes per second.
    pub fn rage_profile(self) -> Profile {
        match self {
            Difficulty::Easy => Profile {
                subdivisions: 2,
                min_gap_ms: 200.0,
                jack_gap_ms: 280.0,
                max_nps: 3.5,
                chord_share: 0.0,
            },
            Difficulty::Normal => Profile {
                subdivisions: 4,
                min_gap_ms: 100.0,
                jack_gap_ms: 200.0,
                max_nps: 6.0,
                chord_share: 0.08,
            },
            Difficulty::Hard => Profile {
                subdivisions: 4,
                min_gap_ms: 85.0,
                jack_gap_ms: 160.0,
                max_nps: 9.5,
                chord_share: 0.15,
            },
        }
    }

    /// Whether the rage phase puts a note on this 16th of a beat (`position` 0..=3) even
    /// when nothing was detected there, so the phase is dense in every song with a steady
    /// tempo: Easy plays the beats and every other off-beat, Normal a gallop (1, &, a),
    /// Hard every 16th. The usual gap and density limits still apply afterwards.
    fn rage_fills(self, beat: i64, position: i64) -> bool {
        match self {
            Difficulty::Easy => position == 0 || (position == 2 && beat.rem_euclid(2) == 1),
            Difficulty::Normal => position != 1,
            Difficulty::Hard => true,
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

/// Length of the stretches in which the tempo grid is checked against the music.
const SECTION_MS: f64 = 8000.0;
/// Share of onset strength that must sit on the 16th-note grid for a section to be snapped.
const MIN_GRID_FIT: f64 = 0.7;

/// Strength-weighted share of onsets that lie on the 16th-note grid of `tempo`.
fn grid_fit(onsets: &[Onset], tempo: &Tempo) -> f64 {
    let step = tempo.period_ms / 4.0;
    let tolerance = (step * 0.3).min(25.0);
    let (mut on_grid, mut total) = (0.0, 0.0);
    for onset in onsets {
        let weight = f64::from(onset.strength.max(0.0));
        let nearest = ((onset.t_ms - tempo.offset_ms) / step).round() * step + tempo.offset_ms;
        if (onset.t_ms - nearest).abs() <= tolerance {
            on_grid += weight;
        }
        total += weight;
    }
    if total > 0.0 { on_grid / total } else { 0.0 }
}

/// Places onsets on the tempo grid section by section. A section the song-wide tempo does
/// not fit (a tempo change, a free-time break) gets its own tempo if it has a steady one,
/// and otherwise keeps the raw onset times, so notes always follow what is actually heard.
fn place_on_grid(onsets: &[Onset], song_tempo: Option<Tempo>, subdivisions: u32) -> Vec<Candidate> {
    let Some(song_tempo) = song_tempo else {
        return unsnapped(onsets);
    };
    let mut out = Vec::new();
    let mut start = 0;
    while start < onsets.len() {
        let section_end_ms = ((onsets[start].t_ms / SECTION_MS).floor() + 1.0) * SECTION_MS;
        let end = start + onsets[start..].partition_point(|o| o.t_ms < section_end_ms);
        let section = &onsets[start..end];
        let fits = |tempo: &Tempo| grid_fit(section, tempo) >= MIN_GRID_FIT;
        let tempo = if fits(&song_tempo) {
            Some(song_tempo)
        } else {
            estimate(section).filter(|local| local.is_steady() && fits(local))
        };
        match tempo {
            Some(tempo) => out.extend(snap_to_grid(section, &tempo, subdivisions)),
            None => out.extend(unsnapped(section)),
        }
        start = end;
    }
    out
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

/// How long after the first note the chart stays easy, whatever the difficulty.
pub const INTRO_MS: f64 = 4000.0;
/// In the intro, notes are never closer than this even when the beat itself is faster.
pub const INTRO_MIN_GAP_MS: f64 = 400.0;

/// Thins the opening of the chart so a first-time player can find the beat: for `INTRO_MS`
/// after the first note there is at most one note per beat, the on-beat one where there is
/// a choice, and never two closer than `INTRO_MIN_GAP_MS`. Without a tempo a beat is taken
/// to be half a second. Returns the notes and the time the intro ends.
fn intro_ramp(notes: Vec<Candidate>) -> (Vec<Candidate>, f64) {
    let Some(first) = notes.first() else {
        return (notes, 0.0);
    };
    let intro_end = first.t_ms + INTRO_MS;
    let mut out: Vec<Candidate> = Vec::with_capacity(notes.len());
    for note in notes {
        if note.t_ms >= intro_end {
            out.push(note);
            continue;
        }
        match out.last_mut() {
            // Two candidates in one beat: the on-beat one stays, then the stronger one.
            Some(kept) if kept.beat == note.beat => {
                let better = (note.on_beat, note.strength) > (kept.on_beat, kept.strength);
                let previous_ms = out.len().checked_sub(2).map(|i| out[i].t_ms);
                let fits = previous_ms.is_none_or(|t| note.t_ms - t >= INTRO_MIN_GAP_MS - 0.5);
                if better && fits {
                    *out.last_mut().expect("just matched") = note;
                }
            }
            Some(kept) if note.t_ms - kept.t_ms < INTRO_MIN_GAP_MS - 0.5 => {}
            _ => out.push(note),
        }
    }
    (out, intro_end)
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
fn assign_lanes(
    notes: &[Candidate],
    chords: &[bool],
    profile: &Profile,
    jack_gap_at: &dyn Fn(f64) -> f64,
) -> Vec<Note> {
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
        lane_free_at[lane] = note.t_ms + jack_gap_at(note.t_ms);

        if chords[i]
            && let Some(second) = pick(&lane_free_at, (lane + 2) % lanes, Some(lane))
        {
            out.push(Note {
                t_ms,
                lane: second as u8,
            });
            lane_free_at[second] = note.t_ms + jack_gap_at(note.t_ms);
        }
        last = Some((note.t_ms, lane));
    }

    out.sort();
    out.dedup();
    out
}

pub const MIN_SAMPLE_RATE: u32 = 8_000;
pub const MAX_SAMPLE_RATE: u32 = 192_000;
pub const MIN_SECONDS: f64 = 5.0;
pub const MAX_SECONDS: f64 = 600.0;

#[derive(Debug, Clone, PartialEq)]
pub enum GenerateError {
    SampleRate(u32),
    TooShort {
        seconds: f64,
    },
    TooLong {
        seconds: f64,
    },
    /// The samples contain NaN or infinity, which means the decoder produced garbage.
    NotFinite,
    /// Nothing rhythmic enough to place notes on (for example, silence).
    NoBeats,
}

impl std::fmt::Display for GenerateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::SampleRate(rate) => {
                write!(
                    f,
                    "sample rate {rate} Hz is not supported ({MIN_SAMPLE_RATE}-{MAX_SAMPLE_RATE} Hz)"
                )
            }
            Self::TooShort { seconds } => {
                write!(
                    f,
                    "the audio is {seconds:.1} s long; at least {MIN_SECONDS:.0} s is needed"
                )
            }
            Self::TooLong { seconds } => {
                write!(
                    f,
                    "the audio is {seconds:.0} s long; the limit is {MAX_SECONDS:.0} s"
                )
            }
            Self::NotFinite => write!(f, "the audio contains invalid samples (NaN or infinity)"),
            Self::NoBeats => write!(
                f,
                "no clear beats were found; the audio may be silent or have no rhythm"
            ),
        }
    }
}

impl std::error::Error for GenerateError {}

/// The rage phase of a boss level: where it is, and the denser notes charted inside it.
struct Rage {
    start_ms: f64,
    end_ms: f64,
    notes: Vec<Candidate>,
}

/// Nominal length of the rage phase; with a tempo it is a whole number of beats near this.
const RAGE_MS: f64 = 8000.0;
/// The rage phase starts at least this long after the intro, and ends this long before
/// the last note may fall.
const RAGE_MARGIN_MS: f64 = 2000.0;

/// Finds the loudest stretch of the song (the chorus, in most music) and charts it with
/// the difficulty's rage limits. `base` is the chart without a rage phase. None when the
/// song is too short for one, or when the stretch would come out no denser than it was.
#[allow(clippy::too_many_arguments)]
fn rage_phase(
    pcm: &[f32],
    sample_rate: u32,
    difficulty: Difficulty,
    onsets: &[Onset],
    tempo: Option<Tempo>,
    base: &[Candidate],
    intro_end_ms: f64,
    duration_ms: f64,
) -> Option<Rage> {
    let profile = difficulty.profile();
    let rage_profile = difficulty.rage_profile();
    let (length_ms, step_ms, origin_ms) = match tempo {
        Some(tempo) => {
            let beats = (RAGE_MS / tempo.period_ms).round().max(4.0);
            (beats * tempo.period_ms, tempo.period_ms, tempo.offset_ms)
        }
        None => (RAGE_MS, 500.0, 0.0),
    };
    let (start_ms, end_ms) = loudest_section(
        pcm,
        sample_rate,
        length_ms,
        step_ms,
        origin_ms,
        intro_end_ms + RAGE_MARGIN_MS,
        duration_ms - LEAD_OUT_MS - RAGE_MARGIN_MS,
    )?;
    let inside = |t_ms: f64| t_ms >= start_ms - 0.5 && t_ms < end_ms - 0.5;

    let mut dense = place_on_grid(onsets, tempo, rage_profile.subdivisions);
    dense.retain(|c| inside(c.t_ms));
    // Where the song keeps its tempo through the phase, every beat (and half beat) gets a
    // note even when nothing was detected there. Detected onsets are stronger, so they win
    // wherever the limits force a choice.
    if let Some(tempo) = tempo {
        let section: Vec<Onset> = onsets.iter().filter(|o| inside(o.t_ms)).copied().collect();
        if grid_fit(&section, &tempo) >= MIN_GRID_FIT {
            let step = tempo.period_ms / 4.0;
            let mut slot = ((start_ms - tempo.offset_ms) / step).ceil() as i64;
            loop {
                let t_ms = tempo.offset_ms + slot as f64 * step;
                if t_ms >= end_ms - 0.5 {
                    break;
                }
                let (beat, position) = (slot.div_euclid(4), slot.rem_euclid(4));
                if inside(t_ms)
                    && difficulty.rage_fills(beat, position)
                    && dense.iter().all(|c| (c.t_ms - t_ms).abs() > 1.0)
                {
                    dense.push(Candidate {
                        t_ms,
                        // Far below any detected onset; among themselves the beat comes
                        // first, then the off-beat, then the 16ths.
                        strength: match position {
                            0 => 3e-6,
                            2 => 2e-6,
                            _ => 1e-6,
                        },
                        bands: [0.0; BANDS],
                        beat,
                        on_beat: position == 0,
                    });
                }
                slot += 1;
            }
        }
    }
    let mut notes = thin(dense, &rage_profile, duration_ms);
    // Keep the ordinary gap to the notes just outside the phase.
    notes.retain(|c| {
        base.iter()
            .filter(|b| !inside(b.t_ms))
            .all(|b| (b.t_ms - c.t_ms).abs() >= profile.min_gap_ms - 0.5)
    });
    let before = base.iter().filter(|b| inside(b.t_ms)).count();
    (notes.len() > before).then_some(Rage {
        start_ms,
        end_ms,
        notes,
    })
}

/// Builds a beatmap from mono PCM samples.
pub fn generate(
    pcm: &[f32],
    sample_rate: u32,
    difficulty: Difficulty,
) -> Result<Beatmap, GenerateError> {
    build(pcm, sample_rate, difficulty, false, None)
}

/// [`generate`] (or [`generate_boss`] with `boss`) for a song that was asked for at a known
/// tempo. A detected tempo that is twice, half, 3/2 or 2/3 of `asked_bpm` (within 8%) is
/// replaced by the grid near `asked_bpm`, and the notes are placed on that grid. With
/// `None`, or a detected tempo unrelated to it, the result is the same as without.
pub fn generate_asked(
    pcm: &[f32],
    sample_rate: u32,
    difficulty: Difficulty,
    boss: bool,
    asked_bpm: Option<f64>,
) -> Result<Beatmap, GenerateError> {
    build(pcm, sample_rate, difficulty, boss, asked_bpm)
}

/// Builds the beatmap of a boss level: the same chart as [`generate`], except that the
/// loudest stretch of the song becomes the boss's rage phase, charted more densely and
/// recorded in [`Beatmap::rage`]. A song too short for one gets exactly the chart
/// `generate` gives.
pub fn generate_boss(
    pcm: &[f32],
    sample_rate: u32,
    difficulty: Difficulty,
) -> Result<Beatmap, GenerateError> {
    build(pcm, sample_rate, difficulty, true, None)
}

fn build(
    pcm: &[f32],
    sample_rate: u32,
    difficulty: Difficulty,
    boss: bool,
    asked_bpm: Option<f64>,
) -> Result<Beatmap, GenerateError> {
    if !(MIN_SAMPLE_RATE..=MAX_SAMPLE_RATE).contains(&sample_rate) {
        return Err(GenerateError::SampleRate(sample_rate));
    }
    let duration_ms = pcm.len() as f64 * 1000.0 / f64::from(sample_rate);
    if duration_ms < MIN_SECONDS * 1000.0 {
        return Err(GenerateError::TooShort {
            seconds: duration_ms / 1000.0,
        });
    }
    if duration_ms > MAX_SECONDS * 1000.0 {
        return Err(GenerateError::TooLong {
            seconds: duration_ms / 1000.0,
        });
    }
    if pcm.iter().any(|s| !s.is_finite()) {
        return Err(GenerateError::NotFinite);
    }
    let profile = difficulty.profile();
    let profile_jack_gap_ms = profile.jack_gap_ms;

    let onsets = pick_onsets(&spectral_flux(pcm, sample_rate));
    let tempo = estimate_near(&onsets, asked_bpm).filter(Tempo::is_steady);
    let candidates = place_on_grid(&onsets, tempo, profile.subdivisions);
    let (mut selected, intro_end_ms) = intro_ramp(thin(candidates, &profile, duration_ms));
    let rage = if boss && !selected.is_empty() {
        rage_phase(
            pcm,
            sample_rate,
            difficulty,
            &onsets,
            tempo,
            &selected,
            intro_end_ms,
            duration_ms,
        )
    } else {
        None
    };
    let mut rage_section = None;
    let mut rage_window = (f64::MAX, f64::MAX);
    if let Some(rage) = rage {
        rage_window = (rage.start_ms - 0.5, rage.end_ms - 0.5);
        selected.retain(|c| c.t_ms < rage_window.0 || c.t_ms >= rage_window.1);
        selected.extend(rage.notes);
        selected.sort_by(|a, b| a.t_ms.total_cmp(&b.t_ms));
        rage_section = Some(Section {
            start_ms: rage.start_ms.round() as u32,
            end_ms: (rage.end_ms.round() as u32).min(duration_ms.round() as u32),
        });
    }
    let rage_jack_gap_ms = difficulty.rage_profile().jack_gap_ms;
    let jack_gap_at = move |t_ms: f64| {
        if t_ms >= rage_window.0 && t_ms < rage_window.1 {
            rage_jack_gap_ms
        } else {
            profile_jack_gap_ms
        }
    };
    let mut chords = mark_chords(&selected, &profile);
    // The intro is one key at a time.
    for (chord, note) in chords.iter_mut().zip(&selected) {
        *chord &= note.t_ms >= intro_end_ms;
    }
    let notes = assign_lanes(&selected, &chords, &profile, &jack_gap_at);
    if notes.is_empty() {
        return Err(GenerateError::NoBeats);
    }

    Ok(Beatmap {
        format: FORMAT,
        difficulty,
        bpm_x100: tempo.map_or(0, |t| (t.bpm() * 100.0).round() as u32),
        offset_ms: tempo.map_or(0, |t| t.offset_ms.round() as u32),
        duration_ms: duration_ms.round() as u32,
        notes,
        rage: rage_section,
        // The generator hears samples, not the file: whoever has the file names it.
        audio_hash: None,
    })
}
