//! Tries the real AI services from the command line, with the same code the server uses.
//!
//!     beatmint-ai check                 which keys are set (names only), nothing is called
//!     beatmint-ai smoke [prompt]        Claude, ElevenLabs Music and speech, one at a time, timed
//!     beatmint-ai fallbacks [--force]   the backup levels for web/public/fallback/
//!
//! Run through `just ai-smoke` / `just make-fallbacks`, which load `.env`. A missing key is
//! not an error: the step that needs it is skipped and named.

use beatmint_engine::{Difficulty, generate};
use beatmint_server::ai::{self, SongPlan};
use beatmint_server::providers::{Providers, SONG_MS};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};
use std::time::Instant;

const SMOKE_PROMPT: &str = "synthwave ขับรถกลางคืน เร็ว มันส์";
const SMOKE_LINE: &str = "เล่นได้ดี! คอมโบ 42 อีกนิดเดียวก็ขึ้นอันดับหนึ่ง";
const SAMPLE_RATE: u32 = 44_100;
/// A chart with fewer notes than this is too thin to put in front of an audience.
const FEW_NOTES: usize = 40;

/// The backup levels: file name and the prompt a player might have typed.
const FALLBACKS: [(&str, &str); 4] = [
    ("luktung-cyberpunk", "ลูกทุ่ง cyberpunk กลองหนัก ซินธ์นีออน"),
    ("lofi-rain", "lo-fi ฝนตก ชิลๆ อ่านหนังสือ"),
    ("edm-fast", "EDM เร็ว มันส์ แบบเทศกาลดนตรี"),
    ("thai-trap", "ดนตรีไทยเดิม ระนาดเอก ผสม trap เบส 808"),
];

fn seconds(since: Instant) -> f64 {
    (since.elapsed().as_secs_f64() * 10.0).round() / 10.0
}

struct Chart {
    bpm: f64,
    notes: usize,
    seconds: f64,
    beatmap: Value,
}

/// Decodes with ffmpeg, as the server's transcoder does, and lets the engine chart the song.
fn chart(path: &Path, difficulty: Difficulty) -> Result<Chart, String> {
    let ffmpeg = std::env::var("FFMPEG")
        .ok()
        .filter(|v| !v.trim().is_empty());
    let decoded = Command::new(ffmpeg.as_deref().unwrap_or("ffmpeg"))
        .args(["-v", "error", "-i"])
        .arg(path)
        .args([
            "-f",
            "f32le",
            "-ac",
            "1",
            "-ar",
            &SAMPLE_RATE.to_string(),
            "-",
        ])
        .output()
        .map_err(|e| format!("ffmpeg could not be run: {e}"))?;
    if !decoded.status.success() {
        return Err(format!(
            "ffmpeg could not read {}: {}",
            path.display(),
            String::from_utf8_lossy(&decoded.stderr).trim()
        ));
    }
    let pcm: Vec<f32> = decoded
        .stdout
        .as_chunks::<4>()
        .0
        .iter()
        .map(|b| f32::from_le_bytes(*b))
        .collect();
    let beatmap = generate(&pcm, SAMPLE_RATE, difficulty).map_err(|e| format!("engine: {e:?}"))?;
    Ok(Chart {
        bpm: beatmap.bpm_x100 as f64 / 100.0,
        notes: beatmap.notes.len(),
        seconds: pcm.len() as f64 / SAMPLE_RATE as f64,
        beatmap: serde_json::to_value(&beatmap).map_err(|e| e.to_string())?,
    })
}

fn write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    std::fs::write(path, bytes).map_err(|e| format!("could not write {}: {e}", path.display()))
}

fn say_missing(providers: &Providers) {
    let missing = providers.missing();
    if !missing.is_empty() {
        println!("not set in .env: {}", missing.join(", "));
    }
}

/// The plan from Claude when its key is set; otherwise the built-in rewrite, and says so.
async fn plan_for(providers: &Providers, prompt: &str) -> Result<(SongPlan, Option<f64>), String> {
    if providers.can_plan() {
        let started = Instant::now();
        let plan = providers.plan(prompt).await?;
        Ok((plan, Some(seconds(started))))
    } else {
        Ok((ai::mock_plan(prompt), None))
    }
}

async fn smoke(providers: &Providers, prompt: &str, out: &Path) -> Result<(), String> {
    say_missing(providers);
    if !providers.can_plan() && !providers.can_compose() {
        println!("nothing to try yet: add the keys to .env and run this again");
        return Ok(());
    }
    std::fs::create_dir_all(out).map_err(|e| format!("could not create {}: {e}", out.display()))?;
    let mut report = json!({ "prompt": prompt, "songMs": SONG_MS });

    println!(
        "1/3 Claude ({}) reads the prompt: {prompt}",
        providers.plan_model
    );
    let (plan, took) = plan_for(providers, prompt).await?;
    match took {
        Some(took) => {
            println!(
                "    {took} s · \"{}\" · {} BPM · {:?}",
                plan.title, plan.bpm, plan.difficulty
            );
            println!("    music prompt: {}", plan.music_prompt);
            report["plan"] = json!({ "seconds": took, "model": providers.plan_model });
        }
        None => {
            println!("    skipped (ANTHROPIC_API_KEY): using the built-in rewrite of the prompt")
        }
    }
    write(
        &out.join("plan.json"),
        &serde_json::to_vec_pretty(&plan).unwrap(),
    )?;

    println!(
        "2/3 ElevenLabs Music ({}) composes {} s",
        providers.music_model,
        SONG_MS / 1000
    );
    if providers.can_compose() {
        let started = Instant::now();
        let song = providers.compose(&plan.music_prompt).await?;
        let took = seconds(started);
        let path = out.join("song.mp3");
        write(&path, &song)?;
        println!(
            "    {took} s · {} kB · {}",
            song.len() / 1000,
            path.display()
        );
        report["music"] =
            json!({ "seconds": took, "bytes": song.len(), "model": providers.music_model });
        let chart = chart(&path, plan.difficulty)?;
        write(
            &out.join("beatmap.json"),
            &serde_json::to_vec(&chart.beatmap).unwrap(),
        )?;
        println!(
            "    engine: {:.1} BPM (asked for {}) · {} notes at {:?} · {:.1} s of audio",
            chart.bpm, plan.bpm, chart.notes, plan.difficulty, chart.seconds
        );
        if chart.notes < FEW_NOTES {
            println!(
                "    WARNING: only {} notes; this song would make a thin level",
                chart.notes
            );
        }
        report["engine"] = json!({ "bpm": chart.bpm, "askedBpm": plan.bpm, "notes": chart.notes, "audioSeconds": chart.seconds });
    } else {
        println!("    skipped (ELEVENLABS_API_KEY)");
    }

    println!(
        "3/3 ElevenLabs speech ({}) reads a line in Thai",
        providers.speech_model
    );
    if providers.can_speak() {
        let started = Instant::now();
        let voice = providers.speak(SMOKE_LINE).await?;
        let took = seconds(started);
        let path = out.join("commentary.mp3");
        write(&path, &voice)?;
        println!(
            "    {took} s · {} kB · {}",
            voice.len() / 1000,
            path.display()
        );
        report["speech"] = json!({ "seconds": took, "bytes": voice.len(), "characters": SMOKE_LINE.chars().count(), "model": providers.speech_model });
    } else {
        println!("    skipped (ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID)");
    }
    write(
        &out.join("report.json"),
        &serde_json::to_vec_pretty(&report).unwrap(),
    )?;
    println!("report: {}", out.join("report.json").display());
    Ok(())
}

async fn fallbacks(providers: &Providers, out: &Path, force: bool) -> Result<(), String> {
    say_missing(providers);
    if !providers.can_compose() {
        println!("backup levels need ELEVENLABS_API_KEY: nothing was made");
        return Ok(());
    }
    if !providers.can_plan() {
        println!(
            "without ANTHROPIC_API_KEY the music prompts are the built-in rewrite, not Claude's"
        );
    }
    std::fs::create_dir_all(out).map_err(|e| format!("could not create {}: {e}", out.display()))?;
    let manifest_path = out.join("manifest.json");
    let mut manifest: Value = std::fs::read(&manifest_path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_else(|| json!({}));
    if !manifest["levels"].is_array() {
        manifest["levels"] = json!([]);
    }
    for (index, (slug, prompt)) in FALLBACKS.iter().enumerate() {
        let file = format!("{slug}.mp3");
        let path = out.join(&file);
        let listed = |manifest: &Value| {
            manifest["levels"]
                .as_array()
                .is_some_and(|levels| levels.iter().any(|l| l["audio"] == file.as_str()))
        };
        println!("{}/{} {prompt}", index + 1, FALLBACKS.len());
        if path.exists() && listed(&manifest) && !force {
            println!("    already there ({file}); --force makes it again");
            continue;
        }
        let (plan, _) = plan_for(providers, prompt).await?;
        let started = Instant::now();
        let song = providers.compose(&plan.music_prompt).await?;
        write(&path, &song)?;
        let chart = chart(&path, plan.difficulty)?;
        println!(
            "    \"{}\" · {} s · {} kB · {:.1} BPM · {} notes",
            plan.title,
            seconds(started),
            song.len() / 1000,
            chart.bpm,
            chart.notes
        );
        if chart.notes < FEW_NOTES {
            println!(
                "    WARNING: only {} notes; make this one again with --force or change its prompt",
                chart.notes
            );
        }
        let entry = json!({ "title": plan.title, "audio": file, "prompt": prompt, "musicPrompt": plan.music_prompt, "bpm": chart.bpm, "notes": chart.notes });
        let levels = manifest["levels"].as_array_mut().expect("set above");
        levels.retain(|level| level["audio"] != file.as_str());
        levels.push(entry);
        // Written after every song, so a failure later keeps what was already paid for.
        write(
            &manifest_path,
            &serde_json::to_vec_pretty(&manifest).unwrap(),
        )?;
    }
    println!("manifest: {}", manifest_path.display());
    Ok(())
}

#[tokio::main]
async fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let providers = Providers::from_env();
    let flag = |name: &str| args.iter().any(|a| a == name);
    let option = |name: &str| {
        args.iter()
            .position(|a| a == name)
            .and_then(|i| args.get(i + 1))
            .map(PathBuf::from)
    };
    let result = match args.first().map(String::as_str) {
        Some("check") => {
            let missing = providers.missing();
            if missing.is_empty() {
                println!("all three are set: ANTHROPIC_API_KEY, ELEVENLABS_API_KEY, ELEVENLABS_VOICE_ID");
            } else {
                say_missing(&providers);
            }
            println!("models: {} · {} · {}", providers.plan_model, providers.music_model, providers.speech_model);
            Ok(())
        }
        Some("smoke") => {
            let prompt = args.get(1).filter(|a| !a.starts_with("--")).map(String::as_str).unwrap_or(SMOKE_PROMPT);
            match ai::clean_prompt(prompt) {
                Some(prompt) => smoke(&providers, &prompt, &option("--out").unwrap_or_else(|| "fixtures/ai-smoke".into())).await,
                None => Err(format!("the prompt must be 1 to {} characters", ai::MAX_PROMPT_CHARS)),
            }
        }
        Some("fallbacks") => {
            fallbacks(&providers, &option("--out").unwrap_or_else(|| "web/public/fallback".into()), flag("--force")).await
        }
        _ => Err("usage: beatmint-ai check | smoke [prompt] [--out dir] | fallbacks [--force] [--out dir]".into()),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("FAILED: {error}");
            ExitCode::FAILURE
        }
    }
}
