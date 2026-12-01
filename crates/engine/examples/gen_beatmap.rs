//! Generate a beatmap from an audio file on disk and print a summary.
//!
//!     cargo run -p beatmint-engine --example gen_beatmap -- song.mp3 [easy|normal|hard] [out.json]
//!
//! Decoding is delegated to `ffmpeg` (must be on PATH); the engine itself only sees PCM.

use beatmint_engine::onset::{pick_onsets, spectral_flux};
use beatmint_engine::tempo::estimate;
use beatmint_engine::{Difficulty, generate};
use std::process::Command;

const SAMPLE_RATE: u32 = 44_100;

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(path) = args.first() else {
        return Err("usage: gen_beatmap <audio file> [easy|normal|hard] [out.json]".into());
    };
    let difficulty = match args.get(1).map(String::as_str) {
        None | Some("normal") => Difficulty::Normal,
        Some("easy") => Difficulty::Easy,
        Some("hard") => Difficulty::Hard,
        Some(other) => return Err(format!("unknown difficulty '{other}'").into()),
    };

    let decoded = Command::new("ffmpeg")
        .args(["-v", "error", "-i", path, "-f", "f32le", "-ac", "1", "-ar"])
        .arg(SAMPLE_RATE.to_string())
        .arg("-")
        .output()?;
    if !decoded.status.success() {
        return Err(format!(
            "ffmpeg failed: {}",
            String::from_utf8_lossy(&decoded.stderr)
        )
        .into());
    }
    let pcm: Vec<f32> = decoded
        .stdout
        .as_chunks::<4>()
        .0
        .iter()
        .map(|b| f32::from_le_bytes(*b))
        .collect();

    let started = std::time::Instant::now();
    let beatmap = generate(&pcm, SAMPLE_RATE, difficulty)?;
    let elapsed = started.elapsed();
    beatmap.validate()?;

    let seconds = f64::from(beatmap.duration_ms) / 1000.0;
    let per_lane: Vec<usize> = (0..4)
        .map(|l| beatmap.notes.iter().filter(|n| n.lane == l).count())
        .collect();
    println!("file        {path}");
    println!("duration    {seconds:.1} s");
    println!(
        "tempo       {:.2} BPM, first beat at {} ms",
        f64::from(beatmap.bpm_x100) / 100.0,
        beatmap.offset_ms
    );
    println!(
        "notes       {} ({:.2} per second), per lane {per_lane:?}",
        beatmap.notes.len(),
        beatmap.notes.len() as f64 / seconds
    );
    let onsets = pick_onsets(&spectral_flux(&pcm, SAMPLE_RATE));
    let raw_tempo = estimate(&onsets);
    println!(
        "onsets      {} detected ({:.2} per second), best grid {:.2} BPM (confidence {:.2}, contrast {:.1})",
        onsets.len(),
        onsets.len() as f64 / seconds,
        raw_tempo.map_or(0.0, |t| t.bpm()),
        raw_tempo.map_or(0.0, |t| t.confidence),
        raw_tempo.map_or(0.0, |t| t.contrast),
    );
    println!("hash        {}", beatmap.hash_hex());
    println!("generated   in {elapsed:.0?}");

    if let Some(out) = args.get(2) {
        std::fs::write(out, serde_json::to_string(&beatmap)?)?;
        println!("written to  {out}");
    }
    Ok(())
}
