//! Measures onset detection and tempo estimation against DTXMania drum charts.
//!
//!     just bench                 # table per song with the engine's current parameters
//!     just bench --sweep         # grid-search the onset parameters
//!
//! Put songs in `fixtures/dtx/<song>/` (a `.dtx` chart next to its backing track).
//! Audio is decoded with `ffmpeg`, which must be on PATH.

mod dtx;
mod score;

use beatmint_engine::onset::{Envelope, OnsetParams, pick_onsets_with, spectral_flux};
use beatmint_engine::tempo::estimate;
use beatmint_engine::{Difficulty, generate};
use score::{Match, match_events, merge_close};
use std::path::{Path, PathBuf};
use std::process::Command;

const SAMPLE_RATE: u32 = 44_100;
const TOLERANCE_MS: f64 = 50.0;
/// Drum hits closer than this are one event for scoring (flams, pads hit together).
const REFERENCE_MERGE_MS: f64 = 30.0;

struct Song {
    name: String,
    pcm: Vec<f32>,
    envelope: Envelope,
    /// Drum hit times in ms from the start of the audio.
    reference: Vec<f64>,
    main_bpm: f64,
    tempo_count: usize,
}

fn find_charts(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut paths: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
    paths.sort();
    for path in paths {
        if path.is_dir() {
            find_charts(&path, out);
        } else if path
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("dtx"))
        {
            out.push(path);
        }
    }
}

fn decode(path: &Path) -> Result<Vec<f32>, String> {
    let output = Command::new("ffmpeg")
        .args(["-v", "error", "-i"])
        .arg(path)
        .args(["-f", "f32le", "-ac", "1", "-ar"])
        .arg(SAMPLE_RATE.to_string())
        .arg("-")
        .output()
        .map_err(|e| format!("could not run ffmpeg: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "ffmpeg: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ));
    }
    Ok(output
        .stdout
        .as_chunks::<4>()
        .0
        .iter()
        .map(|b| f32::from_le_bytes(*b))
        .collect())
}

/// Resolves the backing-track name from the chart to a file in the song folder.
/// Chart text is often Shift-JIS, so a non-ASCII name may not survive; fall back to `bgm.*`.
fn find_audio(folder: &Path, chart: &dtx::Chart) -> Option<(f64, PathBuf)> {
    for (start_s, file) in &chart.bgm {
        let path = folder.join(file.replace('\\', "/"));
        if path.is_file() {
            return Some((*start_s, path));
        }
    }
    let start_s = chart.bgm.first()?.0;
    let entries = std::fs::read_dir(folder).ok()?;
    let fallback = entries
        .flatten()
        .map(|e| e.path())
        .find(|p| p.file_stem().is_some_and(|s| s.eq_ignore_ascii_case("bgm")))?;
    Some((start_s, fallback))
}

/// Loads one song per folder, using the chart with the most drum hits as the reference.
fn load_songs(dir: &Path) -> Vec<Song> {
    let mut charts = Vec::new();
    find_charts(dir, &mut charts);

    let mut best: std::collections::BTreeMap<PathBuf, (dtx::Chart, PathBuf)> = Default::default();
    for path in charts {
        let Ok(bytes) = std::fs::read(&path) else {
            continue;
        };
        let chart = dtx::parse(&String::from_utf8_lossy(&bytes));
        let folder = path.parent().unwrap_or(dir).to_path_buf();
        if best
            .get(&folder)
            .is_none_or(|(kept, _)| chart.drum_times_s.len() > kept.drum_times_s.len())
        {
            best.insert(folder, (chart, path));
        }
    }

    let mut songs = Vec::new();
    for (folder, (chart, chart_path)) in best {
        let name = folder
            .file_name()
            .map_or_else(|| "?".into(), |n| n.to_string_lossy().into_owned());
        if chart.drum_times_s.is_empty() {
            eprintln!("skip {name}: {} has no drum notes", chart_path.display());
            continue;
        }
        let Some((bgm_start_s, audio)) = find_audio(&folder, &chart) else {
            eprintln!("skip {name}: backing track named in the chart was not found");
            continue;
        };
        let pcm = match decode(&audio) {
            Ok(pcm) => pcm,
            Err(error) => {
                eprintln!("skip {name}: {error}");
                continue;
            }
        };
        let duration_ms = pcm.len() as f64 * 1000.0 / f64::from(SAMPLE_RATE);
        let times: Vec<f64> = chart
            .drum_times_s
            .iter()
            .map(|t| (t - bgm_start_s) * 1000.0)
            .filter(|t| (0.0..=duration_ms).contains(t))
            .collect();
        songs.push(Song {
            name,
            envelope: spectral_flux(&pcm, SAMPLE_RATE),
            pcm,
            reference: merge_close(&times, REFERENCE_MERGE_MS),
            main_bpm: chart.main_bpm,
            tempo_count: chart.tempo_count,
        });
    }
    songs
}

/// "ok" when within 2 %, or names the octave relation to the chart's tempo.
fn tempo_verdict(ours: f64, truth: f64) -> &'static str {
    let near = |ratio: f64| (ours / truth / ratio - 1.0).abs() < 0.02;
    if ours <= 0.0 || truth <= 0.0 {
        "none"
    } else if near(1.0) {
        "ok"
    } else if near(0.5) {
        "ok (half)"
    } else if near(2.0) {
        "ok (double)"
    } else {
        "WRONG"
    }
}

fn truncate(text: &str, width: usize) -> String {
    if text.chars().count() <= width {
        text.to_string()
    } else {
        text.chars().take(width - 1).chain(['…']).collect()
    }
}

fn report(songs: &[Song]) {
    let params = OnsetParams::default();
    println!("Onsets vs drum chart, tolerance ±{TOLERANCE_MS:.0} ms. Parameters: {params:?}\n");
    println!(
        "{:<28} {:>6} {:>7} {:>6} {:>6} {:>6} {:>8} {:>9} {:>9}  {}",
        "song",
        "drums",
        "onsets",
        "prec",
        "recall",
        "F1",
        "hard F1",
        "our BPM",
        "chart BPM",
        "tempo"
    );
    let mut totals = Match::default();
    let mut f1_sum = 0.0;
    let mut tempo_ok = 0;
    for song in songs {
        let onsets = pick_onsets_with(&song.envelope, &params);
        let detected: Vec<f64> = onsets.iter().map(|o| o.t_ms).collect();
        let result = match_events(&song.reference, &detected, TOLERANCE_MS);

        let chart = generate(&song.pcm, SAMPLE_RATE, Difficulty::Hard);
        let mut notes: Vec<f64> = chart.notes.iter().map(|n| f64::from(n.t_ms)).collect();
        notes.dedup();
        let chart_result = match_events(&song.reference, &notes, TOLERANCE_MS);

        let ours = estimate(&onsets).map_or(0.0, |t| t.bpm());
        let verdict = tempo_verdict(ours, song.main_bpm);
        let changes = if song.tempo_count > 1 {
            format!(" ({} tempos in chart)", song.tempo_count)
        } else {
            String::new()
        };
        println!(
            "{:<28} {:>6} {:>7} {:>6.3} {:>6.3} {:>6.3} {:>8.3} {:>9.2} {:>9.2}  {verdict}{changes}",
            truncate(&song.name, 28),
            song.reference.len(),
            detected.len(),
            result.precision(),
            result.recall(),
            result.f1(),
            chart_result.f1(),
            ours,
            song.main_bpm,
        );
        totals.add(&result);
        f1_sum += result.f1();
        tempo_ok += usize::from(verdict.starts_with("ok"));
    }
    println!(
        "\n{:<28} {:>6} {:>7} {:>6.3} {:>6.3} {:>6.3}   mean F1 per song {:.3}   tempo ok {tempo_ok}/{}",
        "ALL (pooled)",
        totals.reference,
        totals.detected,
        totals.precision(),
        totals.recall(),
        totals.f1(),
        f1_sum / songs.len() as f64,
        songs.len(),
    );
}

fn mean_f1(songs: &[Song], params: &OnsetParams) -> (f64, f64, f64) {
    let (mut p, mut r, mut f) = (0.0, 0.0, 0.0);
    for song in songs {
        let detected: Vec<f64> = pick_onsets_with(&song.envelope, params)
            .iter()
            .map(|o| o.t_ms)
            .collect();
        let result = match_events(&song.reference, &detected, TOLERANCE_MS);
        p += result.precision();
        r += result.recall();
        f += result.f1();
    }
    let n = songs.len() as f64;
    (p / n, r / n, f / n)
}

fn sweep(songs: &[Song]) {
    let mut rows: Vec<(OnsetParams, (f64, f64, f64))> = Vec::new();
    for rise_ratio in [1.0, 1.1, 1.2, 1.3, 1.5, 1.8, 2.2] {
        for rise_floor in [0.05, 0.15, 0.3, 0.5, 0.8] {
            for band_peak_weight in [0.0, 0.25, 0.5, 1.0] {
                for weak_onset_ratio in [0.05, 0.1, 0.2, 0.35] {
                    let params = OnsetParams {
                        rise_ratio,
                        rise_floor,
                        band_peak_weight,
                        weak_onset_ratio,
                    };
                    rows.push((params, mean_f1(songs, &params)));
                }
            }
        }
    }
    rows.sort_by(|a, b| b.1.2.total_cmp(&a.1.2));
    let print = |label: &str, params: &OnsetParams, (p, r, f): (f64, f64, f64)| {
        println!(
            "{label:<8} {:>10.2} {:>10.2} {:>11.2} {:>10.2} {p:>7.3} {r:>7.3} {f:>7.3}",
            params.rise_ratio, params.rise_floor, params.band_peak_weight, params.weak_onset_ratio
        );
    };
    println!(
        "Mean per-song scores over {} songs, tolerance ±{TOLERANCE_MS:.0} ms\n",
        songs.len()
    );
    println!(
        "{:<8} {:>10} {:>10} {:>11} {:>10} {:>7} {:>7} {:>7}",
        "", "rise_ratio", "rise_floor", "band_weight", "weak_ratio", "prec", "recall", "F1"
    );
    let current = OnsetParams::default();
    print("current", &current, mean_f1(songs, &current));
    for (rank, (params, scores)) in rows.iter().take(10).enumerate() {
        print(&format!("#{}", rank + 1), params, *scores);
    }
}

fn main() -> std::process::ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let dir = args
        .iter()
        .find(|a| !a.starts_with("--"))
        .map_or("fixtures/dtx", String::as_str);
    let songs = load_songs(Path::new(dir));
    if songs.is_empty() {
        eprintln!(
            "No usable songs in {dir}. Expected folders like {dir}/<song>/ with a .dtx chart and its backing track."
        );
        return std::process::ExitCode::FAILURE;
    }
    if args.iter().any(|a| a == "--sweep") {
        sweep(&songs);
    } else {
        report(&songs);
    }
    std::process::ExitCode::SUCCESS
}
