//! Tries the real AI services from the command line, with the same code the server uses.
//!
//!     beatmint-ai check                 which keys are set (names only), nothing is called
//!     beatmint-ai smoke [prompt]        Gemini, Claude, ElevenLabs Music and speech, one at a time, timed
//!     beatmint-ai boss [prompt]         one whole boss level with the real services, each step timed
//!     beatmint-ai fallbacks [--force]   the backup levels for web/public/fallback/
//!     beatmint-ai commentary [--force]  every line and voice of the announcer, into DATA_DIR
//!     beatmint-ai sfx [--force | --reprocess]  the game's sound effects for web/public/sfx/
//!
//! Run through `just ai-smoke` / `just make-fallbacks`, which load `.env`. A missing key is
//! not an error: the step that needs it is skipped and named.

use beatmint_engine::{Difficulty, generate_asked};
use beatmint_server::ai::{self, SongPlan};
use beatmint_server::announcer::{Announcer, Slot, VARIANTS};
use beatmint_server::boss;
use beatmint_server::gate::Priority;
use beatmint_server::providers::{Llm, Moment, Providers, SONG_MS};
use beatmint_server::store::Store;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};
use std::time::{Duration, Instant};

const SMOKE_PROMPT: &str = "synthwave ขับรถกลางคืน เร็ว มันส์";
const BOSS_PROMPT: &str = "หมอลำซิ่ง 150 BPM งานวัด";
/// Run through every model being compared, after the prompt given on the command line.
const COMPARE_PROMPTS: [&str; 3] = [
    "synthwave ขับรถกลางคืน เร็ว มันส์",
    "หมอลำ EDM งานวัด",
    "lo-fi ฝนตก ชิลๆ อ่านหนังสือ",
];
const COMPARE_MODELS: &str = "claude-opus-5-5,claude-haiku-5-5";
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
    /// The boss's hit points and rage phase (start and end, in seconds), for a boss level.
    hp: u32,
    rage: Option<(f64, f64)>,
    beatmap: Value,
}

/// Decodes with ffmpeg, as the server's transcoder does, and lets the engine chart the song.
/// `asked_bpm` is the tempo the brief asked the music for: a detected tempo that is twice,
/// half, 3/2 or 2/3 of it is put right, as the browser does when it charts the song.
fn chart(path: &Path, difficulty: Difficulty, asked_bpm: Option<u32>) -> Result<Chart, String> {
    chart_as(path, difficulty, false, asked_bpm)
}

/// The same; `with_boss` charts a boss level, with a rage phase.
fn chart_as(
    path: &Path,
    difficulty: Difficulty,
    with_boss: bool,
    asked_bpm: Option<u32>,
) -> Result<Chart, String> {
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
    let asked = asked_bpm.map(f64::from);
    let beatmap = generate_asked(&pcm, SAMPLE_RATE, difficulty, with_boss, asked)
        .map_err(|e| format!("engine: {e:?}"))?;
    Ok(Chart {
        hp: beatmint_engine::boss::solo_hp(&beatmap),
        rage: beatmap.rage.as_ref().map(|rage| {
            (
                f64::from(rage.start_ms) / 1000.0,
                f64::from(rage.end_ms) / 1000.0,
            )
        }),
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

/// Which keys are there. Only "set" or "not set": a value is never shown, nor its length.
fn check(providers: &Providers) {
    let missing = providers.missing();
    for name in [
        "GEMINI_API_KEY",
        "ANTHROPIC_API_KEY",
        "ELEVENLABS_API_KEY",
        "ELEVENLABS_VOICE_ID",
    ] {
        let state = if missing.contains(&name) {
            "not set"
        } else {
            "set"
        };
        println!("  {name:<20} {state}");
    }
    let tencent = if providers.has_tencent() {
        "set"
    } else {
        "not set"
    };
    println!("  {:<20} {tencent}", "OPENROUTER_API_KEY");
    println!("language models, in the order they are asked (LLM_ORDER):");
    for (n, llm) in providers.llms().into_iter().enumerate() {
        let from = match llm {
            Llm::Tencent => "TENCENT_MODEL, through OpenRouter",
            Llm::Gemini => "GEMINI_MODEL",
            Llm::Claude => "CLAUDE_MODEL",
        };
        println!(
            "  {}. {:<7} {}   ({from})",
            n + 1,
            llm.name(),
            providers.model_of(llm)
        );
    }
    println!("  then the built-in stand-ins");
    for llm in providers.llms_without_a_key() {
        println!(
            "  {} is in the order but its key is not set: passed over",
            llm.name()
        );
    }
    println!(
        "ElevenLabs models: {} · {}",
        providers.music_model, providers.speech_model
    );
    println!(
        "Gemini reasoning_effort: {} (GEMINI_REASONING_EFFORT)",
        providers.gemini_effort.as_deref().unwrap_or("not sent")
    );
    println!(
        "ElevenLabs: at most {} requests at the same time (ELEVENLABS_MAX_CONCURRENCY)",
        providers.elevenlabs_at_once()
    );
    if !providers.can_plan() {
        println!("no language model key: plans, bosses and lines will be the built-in ones");
    }
}

/// The plan from a language model (Gemini, then Claude); without one (no key, no credit, an
/// outage) the built-in rewrite of the prompt, as the server would use, and says so.
async fn plan_for(providers: &Providers, prompt: &str) -> SongPlan {
    if !providers.can_plan() {
        return ai::fallback_plan(prompt);
    }
    match providers.plan(prompt).await {
        Ok(plan) => plan,
        Err(e) => {
            println!(
                "    no language model answered ({e}); using the built-in rewrite of the prompt"
            );
            ai::fallback_plan(prompt)
        }
    }
}

/// Tries each service in turn. One step failing does not stop the next: without a language
/// model the built-in rewrite of the prompt and a built-in line go to ElevenLabs, as the
/// server does.
async fn smoke(
    providers: &Providers,
    prompt: &str,
    models: &[String],
    skip_claude: bool,
    skip_gemini: bool,
    out: &Path,
) -> Result<(), String> {
    say_missing(providers);
    if !providers.can_plan() && !providers.can_compose() {
        println!("nothing to try yet: add the keys to .env and run this again");
        return Ok(());
    }
    std::fs::create_dir_all(out).map_err(|e| format!("could not create {}: {e}", out.display()))?;
    let mut report = json!({ "prompt": prompt, "songMs": SONG_MS });
    let use_claude = providers.has_claude() && !skip_claude;
    let why_not = if skip_claude {
        "--skip-claude"
    } else {
        "ANTHROPIC_API_KEY is not set"
    };
    let use_gemini = providers.has_gemini() && !skip_gemini;
    // What is skipped here is skipped for the announcer's line further down as well.
    let providers = &match (use_gemini, use_claude) {
        (true, true) => providers.clone(),
        (true, false) => providers.only_gemini(),
        (false, true) => providers.only_claude(),
        (false, false) => providers.only_gemini().only_claude(),
    };

    // ---- 1: Gemini, the first language model the server asks.
    println!(
        "1/5 Gemini ({}) rewrites the prompt",
        providers.gemini_model
    );
    let mut gemini_plan: Option<SongPlan> = None;
    let gemini = if use_gemini {
        let alone = providers.only_gemini();
        let started = Instant::now();
        match alone.plan_traced(prompt).await {
            Ok(made) => {
                let took = seconds(started);
                println!(
                    "    {took} s · \"{}\" · {} BPM · {:?}",
                    made.value.title, made.value.bpm, made.value.difficulty
                );
                println!("        {}", made.value.music_prompt);
                report["gemini"] =
                    json!({ "seconds": took, "model": made.model, "plan": made.value });
                let effort = providers.gemini_effort.as_deref().unwrap_or("not sent");
                report["gemini"]["reasoningEffort"] = json!(effort);
                let result = format!("ok · {took} s · reasoning_effort {effort}");
                gemini_plan = Some(made.value);
                result
            }
            Err(e) => {
                println!("    FAILED after {} s: {e}", seconds(started));
                println!("    the server would ask Claude next, then use the built-in rewrite");
                format!("FAILED · {e}")
            }
        }
    } else {
        let why = if skip_gemini {
            "--skip-gemini"
        } else {
            "GEMINI_API_KEY is not set"
        };
        println!("    skipped ({why})");
        format!("skipped · {why}")
    };

    // ---- 2: the same prompts through each Claude model, side by side.
    let prompts: Vec<&str> = std::iter::once(prompt)
        .chain(COMPARE_PROMPTS.into_iter().filter(|other| *other != prompt))
        .take(3)
        .collect();
    println!(
        "2/5 Claude rewrites {} prompts with each of: {}",
        prompts.len(),
        models.join(", ")
    );
    let mut plan: Option<SongPlan> = None;
    let claude = if use_claude {
        let mut rows = Vec::new();
        let mut totals = vec![(0.0, 0u32); models.len()];
        let mut last_error = String::new();
        'prompts: for (p, asked) in prompts.iter().enumerate() {
            println!("    prompt: {asked}");
            for (m, model) in models.iter().enumerate() {
                let started = Instant::now();
                match providers.plan_with(model, asked).await {
                    Ok(made) => {
                        let took = seconds(started);
                        totals[m] = (totals[m].0 + took, totals[m].1 + 1);
                        println!(
                            "      {model}: {took} s · \"{}\" · {} BPM · {:?}",
                            made.title, made.bpm, made.difficulty
                        );
                        println!("        {}", made.music_prompt);
                        rows.push(json!({ "prompt": asked, "model": model, "seconds": took, "plan": made }));
                        // The song below is composed from the first plan made for the first prompt.
                        if p == 0 && plan.is_none() {
                            plan = Some(made);
                        }
                    }
                    Err(e) => {
                        println!("      {model}: FAILED after {} s: {e}", seconds(started));
                        rows.push(json!({ "prompt": asked, "model": model, "error": e }));
                        last_error = e;
                    }
                }
            }
            // No model answered the first prompt: the others would only fail the same way.
            if plan.is_none() {
                break 'prompts;
            }
        }
        report["plans"] = json!(rows);
        let averages: Vec<String> = models
            .iter()
            .zip(&totals)
            .filter(|(_, (_, count))| *count > 0)
            .map(|(model, (total, count))| format!("{model} {:.1} s", total / *count as f64))
            .collect();
        if plan.is_some() {
            format!("ok · average per prompt: {}", averages.join(" · "))
        } else {
            format!("FAILED · {last_error}")
        }
    } else {
        println!("    skipped ({why_not})");
        format!("skipped · {why_not}")
    };
    // The song is composed from the plan the server would have used: Gemini's, else Claude's.
    let mut plan = gemini_plan.or(plan).unwrap_or_else(|| {
        let plan = ai::fallback_plan(prompt);
        println!("    using the built-in rewrite instead, as the server would:");
        println!("        {}", plan.music_prompt);
        plan
    });
    report["claude"] = json!(claude);
    report["geminiResult"] = json!(gemini);
    report["plan"] = json!(plan);
    write(
        &out.join("plan.json"),
        &serde_json::to_vec_pretty(&plan).unwrap(),
    )?;

    // ---- 3 and 4: the music, and what the engine makes of it.
    println!(
        "3/5 ElevenLabs Music ({}) composes {} s",
        providers.music_model,
        SONG_MS / 1000
    );
    let mut engine = "skipped · there is no song to chart".to_string();
    let music = if providers.can_compose() {
        let started = Instant::now();
        let asked_for = plan.music_prompt.clone();
        match providers.compose_for(&mut plan, prompt).await {
            Ok(song) => {
                if plan.music_prompt != asked_for {
                    println!(
                        "    the first brief was refused; made from the one without the prompt's own words"
                    );
                    report["plan"] = json!(plan);
                    report["musicRetried"] = json!(true);
                    write(
                        &out.join("plan.json"),
                        &serde_json::to_vec_pretty(&plan).unwrap(),
                    )?;
                }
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
                println!("4/5 The engine charts the song");
                engine = match chart(&path, plan.difficulty, Some(plan.bpm)) {
                    Ok(chart) => {
                        write(
                            &out.join("beatmap.json"),
                            &serde_json::to_vec(&chart.beatmap).unwrap(),
                        )?;
                        report["engine"] = json!({ "bpm": chart.bpm, "askedBpm": plan.bpm, "notes": chart.notes, "audioSeconds": chart.seconds });
                        let thin = if chart.notes < FEW_NOTES {
                            " · WARNING: few notes, a thin level"
                        } else {
                            ""
                        };
                        format!(
                            "ok · {:.1} BPM (asked for {}) · {} notes at {:?} · {:.1} s of audio{thin}",
                            chart.bpm, plan.bpm, chart.notes, plan.difficulty, chart.seconds
                        )
                    }
                    Err(e) => format!("FAILED · {e}"),
                };
                println!("    {engine}");
                format!(
                    "ok · {took} s · {} kB · {}",
                    song.len() / 1000,
                    path.display()
                )
            }
            Err(e) => {
                println!("    FAILED after {} s: {e}", seconds(started));
                format!("FAILED · {e}")
            }
        }
    } else {
        println!("    skipped (ELEVENLABS_API_KEY is not set)");
        "skipped · ELEVENLABS_API_KEY is not set".to_string()
    };

    // ---- 5: the announcer.
    println!(
        "5/5 ElevenLabs speech ({}) reads a line in Thai",
        providers.speech_model
    );
    let speech = if providers.can_speak() {
        let mut line = ai::canned_line(Moment::Good, 0).to_string();
        if providers.can_plan() {
            let started = Instant::now();
            match providers.commentary_line(Moment::Good, &[]).await {
                Ok(written) => {
                    let took = seconds(started);
                    println!("    {took} s · a language model wrote: {written}");
                    report["line"] = json!({ "seconds": took, "text": written });
                    line = written;
                }
                Err(e) => {
                    println!("    no language model wrote the line ({e}); reading a built-in one")
                }
            }
        }
        println!("    line: {line}");
        let started = Instant::now();
        match providers.speak(&line, Priority::Commentary).await {
            Ok(voice) => {
                let took = seconds(started);
                let path = out.join("commentary.mp3");
                write(&path, &voice)?;
                println!(
                    "    {took} s · {} kB · {}",
                    voice.len() / 1000,
                    path.display()
                );
                report["speech"] = json!({ "seconds": took, "bytes": voice.len(), "text": line, "characters": line.chars().count(), "model": providers.speech_model });
                format!(
                    "ok · {took} s · {} kB · {}",
                    voice.len() / 1000,
                    path.display()
                )
            }
            Err(e) => {
                println!("    FAILED after {} s: {e}", seconds(started));
                format!("FAILED · {e}")
            }
        }
    } else {
        println!("    skipped (ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID)");
        "skipped · ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID are needed".to_string()
    };

    let steps = [
        ("Gemini", &gemini),
        ("Claude", &claude),
        ("Music", &music),
        ("Engine", &engine),
        ("Speech", &speech),
    ];
    report["summary"] = json!(
        steps
            .iter()
            .map(|(name, result)| json!({ "step": name, "result": result }))
            .collect::<Vec<_>>()
    );
    write(
        &out.join("report.json"),
        &serde_json::to_vec_pretty(&report).unwrap(),
    )?;
    println!("\nRESULT");
    for (name, result) in steps {
        println!("  {name:<7} {result}");
    }
    println!("report: {}", out.join("report.json").display());
    // A language model failing is reported above but is not the end: the server carries on
    // without it.
    if [&music, &engine, &speech]
        .iter()
        .any(|result| result.starts_with("FAILED"))
    {
        return Err("a step after the language models failed: see RESULT above".into());
    }
    Ok(())
}

/// Times Gemini alone on the request a boss level makes (plan and boss in one reply), once
/// per round for each `reasoning_effort`, in turn so that a slow minute hits them all alike.
/// "default" sends none. Nothing but Gemini is called: no ElevenLabs, no Claude, no chain.
async fn gemini_timing(
    providers: &Providers,
    efforts: &[String],
    rounds: usize,
    pause: Duration,
) -> Result<(), String> {
    const MOST_CALLS: usize = 20;
    const SERVER_WAIT: f64 = 8.0;
    if !providers.has_gemini() {
        println!("not set in .env: GEMINI_API_KEY");
        return Ok(());
    }
    let calls = efforts.len() * rounds;
    if calls == 0 || calls > MOST_CALLS {
        return Err(format!(
            "{} efforts x {rounds} rounds is {calls} requests: it must be 1 to {MOST_CALLS}",
            efforts.len()
        ));
    }
    let prompts = [BOSS_PROMPT, SMOKE_PROMPT, COMPARE_PROMPTS[2]];
    // Longer than the server waits, to see how long a slow reply really takes.
    let patient = providers
        .clone()
        .with_gemini_timeout(Duration::from_secs(25));
    println!(
        "Gemini {} · plan and boss in one request · {calls} requests, {} s apart",
        providers.gemini_model,
        pause.as_secs()
    );
    let mut results: Vec<Vec<Result<f64, String>>> = vec![Vec::new(); efforts.len()];
    let mut asked = 0;
    for round in 0..rounds {
        let prompt = prompts[round % prompts.len()];
        for (e, effort) in efforts.iter().enumerate() {
            // A value the API refuses outright is not asked again.
            if results[e]
                .iter()
                .any(|r| r.as_ref().is_err_and(|e| e.starts_with("HTTP 400")))
            {
                continue;
            }
            if asked > 0 {
                tokio::time::sleep(pause).await;
            }
            asked += 1;
            let sent = (effort != "default").then_some(effort.as_str());
            let started = Instant::now();
            let made = patient.gemini_level_once(prompt, sent).await;
            let took = (started.elapsed().as_secs_f64() * 100.0).round() / 100.0;
            let result = match made {
                Ok(idea) => {
                    let boss = match &idea.boss {
                        Ok(boss) => format!("boss \"{}\"", boss.name),
                        Err(e) => format!("boss refused ({e})"),
                    };
                    println!(
                        "  round {} {effort:<8} {took:>6.2} s  ok · \"{}\" · {} BPM · {boss}",
                        round + 1,
                        idea.plan.title,
                        idea.plan.bpm
                    );
                    Ok(took)
                }
                Err(e) => {
                    println!(
                        "  round {} {effort:<8} {took:>6.2} s  FAILED · {e}",
                        round + 1
                    );
                    Err(e)
                }
            };
            results[e].push(result);
        }
    }
    println!("\nRESULT ({asked} requests)");
    println!("  effort    ok  median   fastest  slowest  over {SERVER_WAIT} s  failures");
    for (effort, results) in efforts.iter().zip(&results) {
        let mut times: Vec<f64> = results
            .iter()
            .filter_map(|r| r.as_ref().ok().copied())
            .collect();
        times.sort_by(f64::total_cmp);
        let failures: Vec<&str> = results
            .iter()
            .filter_map(|r| r.as_ref().err().map(String::as_str))
            .collect();
        let (median, fastest, slowest) = match times.as_slice() {
            [] => ("-".to_string(), "-".to_string(), "-".to_string()),
            times => (
                format!("{:.2}", times[times.len() / 2]),
                format!("{:.2}", times[0]),
                format!("{:.2}", times[times.len() - 1]),
            ),
        };
        let late = times.iter().filter(|t| **t > SERVER_WAIT).count();
        println!(
            "  {effort:<8} {:>2}/{:<2} {median:>6}  {fastest:>7}  {slowest:>7}  {late:>10}  {}",
            times.len(),
            results.len(),
            failures.join(" | ")
        );
    }
    Ok(())
}

/// One whole boss level made by the real services, the way the server makes one, with the
/// time each step took. Nothing here knows about a chain: no RPC, no wallet, no transaction.
async fn boss_smoke(providers: &Providers, prompt: &str, out: &Path) -> Result<(), String> {
    say_missing(providers);
    if !providers.can_compose() {
        println!("a boss level needs a song: set ELEVENLABS_API_KEY in .env and run this again");
        return Ok(());
    }
    std::fs::create_dir_all(out).map_err(|e| format!("could not create {}: {e}", out.display()))?;
    println!("prompt: {prompt}");
    println!("language model: {}", providers.llm_order());
    let usage_before = providers.eleven_usage().await;
    match &usage_before {
        Ok(usage) => println!(
            "ElevenLabs usage counter before: {} of {}",
            usage.character_count, usage.character_limit
        ),
        Err(e) => println!("ElevenLabs usage counter could not be read ({e})"),
    }
    let whole = Instant::now();
    let mut rows: Vec<(&str, f64, String)> = Vec::new();
    let mut report = json!({ "prompt": prompt });

    // ---- 1: the song's plan and the boss, from one request as on the server.
    println!(
        "1/4 A language model writes the brief for the music and invents the boss, in one request"
    );
    let started = Instant::now();
    let asked = match providers.can_plan() {
        true => providers.level_traced(prompt).await,
        false => Err("no language model key is set".to_string()),
    };
    let (mut plan, mut made_boss) = match asked {
        Ok(made) => {
            for skipped in &made.skipped {
                println!("    skipped: {skipped}");
            }
            let plan = made.value.plan;
            println!(
                "    {} ({}) · \"{}\" · {} BPM · {:?}",
                made.by, made.model, plan.title, plan.bpm, plan.difficulty
            );
            let (boss, result) = match made.value.boss {
                Ok(boss) => (boss, format!("ok · {} {}", made.by, made.model)),
                Err(e) => {
                    println!("    the boss that came with it was refused ({e})");
                    println!(
                        "    using the built-in boss for this kind of music, as the server would"
                    );
                    let boss = boss::fallback(prompt, &plan.title);
                    (
                        boss,
                        format!("ok · {} {} · BUILT-IN boss", made.by, made.model),
                    )
                }
            };
            rows.push(("Level", seconds(started), result));
            (plan, boss)
        }
        Err(e) => {
            println!("    no language model answered ({e})");
            println!("    using the built-in rewrite and the built-in boss, as the server would");
            rows.push((
                "Level",
                seconds(started),
                "BUILT-IN · no language model answered".into(),
            ));
            let plan = ai::fallback_plan(prompt);
            let boss = boss::fallback(prompt, &plan.title);
            (plan, boss)
        }
    };
    println!("        {}", plan.music_prompt);
    for form in 1..=boss::FORMS {
        let each = made_boss.form(form);
        println!("    form {form}: {} · {}", each.name, each.personality);
        for line in boss::Line::ALL {
            println!("      {:<8} {}", line.slug(), each.line(line));
        }
    }

    // ---- 2: the song.
    println!(
        "2/4 ElevenLabs Music ({}) composes {} s",
        providers.music_model,
        SONG_MS / 1000
    );
    let started = Instant::now();
    let song_path = out.join("song.mp3");
    let composed = providers.compose_for(&mut plan, prompt).await;
    let have_song = match &composed {
        Ok(song) => {
            write(&song_path, song)?;
            println!("    {} kB · {}", song.len() / 1000, song_path.display());
            rows.push((
                "Music",
                seconds(started),
                format!("ok · {} kB", song.len() / 1000),
            ));
            true
        }
        Err(e) => {
            println!("    FAILED: {e}");
            rows.push(("Music", seconds(started), format!("FAILED · {e}")));
            false
        }
    };

    // ---- 4: the level, with the boss's rage phase.
    println!("3/4 The engine charts the boss level");
    let started = Instant::now();
    if have_song {
        match chart_as(&song_path, plan.difficulty, true, Some(plan.bpm)) {
            Ok(chart) => {
                write(
                    &out.join("beatmap.json"),
                    &serde_json::to_vec(&chart.beatmap).unwrap(),
                )?;
                let rage = match chart.rage {
                    Some((from, to)) => format!("rage phase {from:.1}-{to:.1} s"),
                    None => "no rage phase".to_string(),
                };
                let thin = if chart.notes < FEW_NOTES {
                    " · WARNING: few notes, a thin level"
                } else {
                    ""
                };
                let result = format!(
                    "ok · {:.1} BPM (asked for {}) · {} notes · boss HP {} · {rage}{thin}",
                    chart.bpm, plan.bpm, chart.notes, chart.hp
                );
                println!("    {result}");
                report["engine"] = json!({ "bpm": chart.bpm, "askedBpm": plan.bpm, "notes": chart.notes, "hp": chart.hp, "rage": chart.rage, "audioSeconds": chart.seconds });
                rows.push(("Engine", seconds(started), result));
            }
            Err(e) => {
                println!("    FAILED: {e}");
                rows.push(("Engine", seconds(started), format!("FAILED · {e}")));
            }
        }
    } else {
        println!("    skipped (there is no song to chart)");
        rows.push(("Engine", 0.0, "skipped · there is no song to chart".into()));
    }

    // ---- 4: the boss's four lines, asked for together as on the server; the gate lets
    // as many through at a time as the account allows.
    println!(
        "4/4 ElevenLabs speech ({}) voices the boss's four lines",
        providers.speech_model
    );
    let started = Instant::now();
    if providers.can_speak() {
        let speak = |line: boss::Line| {
            let text = made_boss.line(line).to_string();
            async move {
                let started = Instant::now();
                (
                    line,
                    providers.speak(&text, Priority::Show).await,
                    seconds(started),
                )
            }
        };
        let [opening, half, victory, defeat] = boss::Line::ALL;
        let spoken = tokio::join!(speak(opening), speak(half), speak(victory), speak(defeat));
        let mut voiced = Vec::new();
        let mut characters = 0;
        let mut failures = Vec::new();
        for (line, audio, took) in [spoken.0, spoken.1, spoken.2, spoken.3] {
            match audio {
                Ok(audio) => {
                    let path = out.join(format!("boss-{}.mp3", line.slug()));
                    write(&path, &audio)?;
                    println!(
                        "    {:<8} {took} s · {} kB · {}",
                        line.slug(),
                        audio.len() / 1000,
                        path.display()
                    );
                    characters += made_boss.line(line).chars().count();
                    voiced.push(line);
                }
                Err(e) => {
                    println!("    {:<8} FAILED after {took} s: {e}", line.slug());
                    failures.push(format!("{}: {e}", line.slug()));
                }
            }
        }
        let result = if failures.is_empty() {
            format!("ok · 4 lines · {characters} characters")
        } else {
            format!(
                "FAILED · {} of 4 voiced · {}",
                voiced.len(),
                failures.join(" · ")
            )
        };
        made_boss.voiced = voiced;
        rows.push(("Voices", seconds(started), result));
    } else {
        println!("    skipped (ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID are needed)");
        rows.push(("Voices", 0.0, "skipped · no voice id".into()));
    }
    let level_ready = seconds(whole);

    // ---- 5: the later forms' eight lines. On the server the level is played before these:
    // they are made in the background, behind everything else at the gate.
    println!(
        "5/5 ElevenLabs speech voices the later forms' eight lines (in the background on the server)"
    );
    let started = Instant::now();
    if providers.can_speak() {
        let mut jobs = tokio::task::JoinSet::new();
        for form in 2..=boss::FORMS {
            for line in boss::Line::ALL {
                let providers = providers.clone();
                let text = made_boss.form(form).line(line).to_string();
                jobs.spawn(async move {
                    let started = Instant::now();
                    let audio = providers.speak(&text, Priority::Later).await;
                    (form, line, text, audio, seconds(started))
                });
            }
        }
        let (mut characters, mut made, mut failures) = (0, 0, Vec::new());
        while let Some(joined) = jobs.join_next().await {
            let (form, line, text, audio, took) = joined.map_err(|e| e.to_string())?;
            let file = boss::voice_file(form, line);
            match audio {
                Ok(audio) => {
                    let path = out.join(&file);
                    write(&path, &audio)?;
                    println!("    {file:<18} {took} s · {} kB", audio.len() / 1000);
                    characters += text.chars().count();
                    made += 1;
                    if let Some(each) = made_boss.form_mut(form) {
                        each.voiced.push(line);
                    }
                }
                Err(e) => {
                    println!("    {file:<18} FAILED after {took} s: {e}");
                    failures.push(format!("{file}: {e}"));
                }
            }
        }
        let result = if failures.is_empty() {
            format!("ok · {made} lines · {characters} characters")
        } else {
            format!("FAILED · {made} of 8 voiced · {}", failures.join(" · "))
        };
        rows.push(("Later", seconds(started), result));
    } else {
        println!("    skipped (ELEVENLABS_API_KEY and ELEVENLABS_VOICE_ID are needed)");
        rows.push(("Later", 0.0, "skipped · no voice id".into()));
    }
    let usage_after = providers.eleven_usage().await;
    let used = match (&usage_before, &usage_after) {
        (Ok(before), Ok(after)) => {
            Some(after.character_count.saturating_sub(before.character_count))
        }
        _ => None,
    };

    report["plan"] = json!(plan);
    report["boss"] = json!(made_boss);
    report["gemini"] = json!({ "reasoningEffort": providers.gemini_effort });
    report["steps"] = json!(
        rows.iter()
            .map(|(step, took, result)| json!({ "step": step, "seconds": took, "result": result }))
            .collect::<Vec<_>>()
    );
    report["totalSeconds"] = json!(seconds(whole));
    report["levelReadySeconds"] = json!(level_ready);
    report["elevenUsage"] = json!({
        "before": usage_before.as_ref().ok().map(|u| u.character_count),
        "after": usage_after.as_ref().ok().map(|u| u.character_count),
        "limit": usage_after.as_ref().ok().map(|u| u.character_limit),
        "used": used,
    });
    write(
        &out.join("boss.json"),
        &serde_json::to_vec_pretty(&made_boss).unwrap(),
    )?;
    write(
        &out.join("report.json"),
        &serde_json::to_vec_pretty(&report).unwrap(),
    )?;

    println!("\nRESULT");
    for (step, took, result) in &rows {
        println!("  {step:<7} {took:>5.1} s  {result}");
    }
    println!(
        "  {:<7} {:>5.1} s  from prompt to a boss level ready to play (steps 1-4)",
        "READY", level_ready
    );
    println!(
        "  {:<7} {:>5.1} s  with the later forms' voices too",
        "TOTAL",
        seconds(whole)
    );
    match used {
        Some(used) => {
            println!("  ElevenLabs usage counter (character_count) went up by {used} in this run")
        }
        None => println!("  ElevenLabs usage counter could not be read before and after"),
    }
    println!(
        "  (on the server the boss is made while the song is composed, so the wait is shorter)"
    );
    println!(
        "report: {} · no chain was touched",
        out.join("report.json").display()
    );
    if rows
        .iter()
        .any(|(_, _, result)| result.starts_with("FAILED"))
    {
        return Err("a step failed: see RESULT above".into());
    }
    Ok(())
}

/// The tempo a brief asks the music for: the number before "BPM", if it names one.
fn asked_bpm_in(brief: &str) -> Option<u32> {
    let words: Vec<&str> = brief
        .split(|c: char| !c.is_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect();
    words
        .windows(2)
        .find(|pair| pair[1].eq_ignore_ascii_case("bpm"))
        .and_then(|pair| pair[0].parse().ok())
        .filter(|bpm| (40..=240).contains(bpm))
}

/// Charts the backup songs already on disk again and rewrites their entries in the
/// manifest: the title is checked, the tempo is read knowing what the brief asked for.
/// Calls no service: no song is composed and no language model is asked.
fn rechart_fallbacks(out: &Path) -> Result<(), String> {
    let manifest_path = out.join("manifest.json");
    let bytes = std::fs::read(&manifest_path)
        .map_err(|e| format!("could not read {}: {e}", manifest_path.display()))?;
    let mut manifest: Value = serde_json::from_slice(&bytes)
        .map_err(|e| format!("{} is not JSON: {e}", manifest_path.display()))?;
    let levels = manifest["levels"]
        .as_array_mut()
        .ok_or("the manifest has no levels")?;
    for (index, level) in levels.iter_mut().enumerate() {
        let file = level["audio"].as_str().unwrap_or_default().to_string();
        let prompt = level["prompt"].as_str().unwrap_or_default().to_string();
        let path = out.join(&file);
        println!("{}/{} {prompt}", index + 1, FALLBACKS.len());
        if !FALLBACKS
            .iter()
            .any(|(slug, _)| file == format!("{slug}.mp3"))
            || !path.exists()
        {
            println!("    {file}: not one of the backup songs on disk, left as it is");
            continue;
        }
        let asked = level["askedBpm"]
            .as_u64()
            .map(|bpm| bpm as u32)
            .or_else(|| asked_bpm_in(level["musicPrompt"].as_str().unwrap_or_default()));
        // Older entries do not say how hard they were charted: it is the difficulty that
        // gives the number of notes they recorded.
        let known = level["difficulty"]
            .as_str()
            .and_then(|name| serde_json::from_value(json!(name)).ok());
        let mut difficulty = known.unwrap_or(Difficulty::Normal);
        if known.is_none() {
            for candidate in [Difficulty::Easy, Difficulty::Normal, Difficulty::Hard] {
                if json!(chart(&path, candidate, None)?.notes) == level["notes"] {
                    difficulty = candidate;
                }
            }
        }
        let was = (
            level["title"].clone(),
            level["bpm"].clone(),
            level["notes"].clone(),
        );
        let chart = chart(&path, difficulty, asked)?;
        let title = ai::safe_title(level["title"].as_str().unwrap_or_default(), &prompt);
        level["title"] = json!(title);
        level["bpm"] = json!(chart.bpm);
        level["notes"] = json!(chart.notes);
        level["difficulty"] = json!(difficulty);
        if let Some(asked) = asked {
            level["askedBpm"] = json!(asked);
        }
        let asked = asked.map_or("no tempo in the brief".to_string(), |bpm| {
            format!("asked for {bpm} BPM")
        });
        println!(
            "    \"{title}\" · {:.1} BPM ({asked}) · {} notes at {difficulty:?}",
            chart.bpm, chart.notes
        );
        let now = (
            level["title"].clone(),
            level["bpm"].clone(),
            level["notes"].clone(),
        );
        if was != now {
            println!("    was: {} · {} BPM · {} notes", was.0, was.1, was.2);
        }
    }
    write(
        &manifest_path,
        &serde_json::to_vec_pretty(&manifest).unwrap(),
    )?;
    println!(
        "manifest: {} · no service was called",
        manifest_path.display()
    );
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
            "without GEMINI_API_KEY or ANTHROPIC_API_KEY the music prompts are the built-in rewrite"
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
        let mut plan = plan_for(providers, prompt).await;
        let started = Instant::now();
        let song = providers.compose_for(&mut plan, prompt).await?;
        write(&path, &song)?;
        // The plan's title is already checked; once more here, where it is written down.
        plan.title = ai::safe_title(&plan.title, prompt);
        let chart = chart(&path, plan.difficulty, Some(plan.bpm))?;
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
        let entry = json!({ "title": plan.title, "audio": file, "prompt": prompt, "musicPrompt": plan.music_prompt, "bpm": chart.bpm, "notes": chart.notes, "askedBpm": plan.bpm, "difficulty": plan.difficulty });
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

/// The game's sound effects: name, seconds asked of ElevenLabs, the most kept after the
/// silence before the sound is cut off, and the prompt. One sound a hit can be heard 10 times
/// a second, so the hits are as short as the API makes (0.5 s).
const SOUND_EFFECTS: [(&str, f64, f64, &str); 8] = [
    (
        "hit-perfect",
        0.5,
        0.5,
        "bright 8-bit chiptune sparkle blip, very short rising square wave arpeggio, arcade rhythm game perfect hit, starts instantly, dry, no reverb",
    ),
    (
        "hit-great",
        0.5,
        0.5,
        "crisp 8-bit chiptune ping, one short mid-high square wave note, arcade rhythm game hit, starts instantly, dry, no reverb",
    ),
    (
        "hit-good",
        0.5,
        0.5,
        "soft 8-bit chiptune tick, one short low square wave click, arcade game, starts instantly, dry, no reverb",
    ),
    (
        "miss",
        0.5,
        0.5,
        "short 8-bit chiptune error buzz, falling low sawtooth note, arcade game miss, starts instantly, dry, no reverb",
    ),
    (
        "boss-hurt",
        0.5,
        0.5,
        "8-bit retro arcade monster hurt grunt, short crunchy noise hit, starts instantly, dry, no reverb",
    ),
    (
        "boss-rage",
        2.0,
        2.0,
        "8-bit chiptune alarm, two rising square wave sirens, arcade boss becomes enraged, warning, no music",
    ),
    (
        "boss-defeated",
        2.0,
        2.0,
        "8-bit retro arcade boss explodes into pixels, crunchy noise blast, then a short bright victory jingle",
    ),
    (
        "combo",
        0.5,
        0.5,
        "8-bit chiptune power-up, quick rising square wave arpeggio, short bright arcade combo bonus, starts instantly, dry",
    ),
];
/// What ElevenLabs takes for a second of sound effect when the length is given (pricing
/// page, 13 Dec 2026).
const SFX_CREDITS_PER_SECOND: f64 = 40.0;
/// Where a sound is taken to start: the first moment it is louder than this.
const SFX_START_DB: f64 = -50.0;
/// Every sound is brought to the same peak, so the game's own mix decides what is louder.
const SFX_PEAK_DB: f64 = -3.0;

/// `n_samples` and `max_volume` from ffmpeg's volumedetect report. ffmpeg may set the
/// filter up twice and report an empty first copy, so the last report counts.
fn volume_stats(report: &str) -> Option<(u64, f64)> {
    let field = |name: &str| {
        report.lines().rev().find_map(|line| {
            let (_, rest) = line.split_once(name)?;
            rest.trim()
                .trim_end_matches("dB")
                .trim()
                .parse::<f64>()
                .ok()
        })
    };
    let samples = field("n_samples:")?;
    let peak = field("max_volume:")?;
    (samples > 0.0 && peak.is_finite()).then_some((samples as u64, peak))
}

/// The gain that brings a sound peaking at `peak_db` to `SFX_PEAK_DB`; a nearly silent sound
/// is not raised more than 12 dB, a loud one not lowered more than 12 dB.
fn peak_gain(peak_db: f64) -> f64 {
    let gain = 10f64.powf((SFX_PEAK_DB - peak_db) / 20.0);
    (gain.clamp(0.25, 4.0) * 1000.0).round() / 1000.0
}

fn ffmpeg_program() -> String {
    std::env::var("FFMPEG")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| "ffmpeg".into())
}

fn run_ffmpeg(args: &[&str]) -> Result<String, String> {
    let output = Command::new(ffmpeg_program())
        .args(args)
        .output()
        .map_err(|e| format!("could not run ffmpeg: {e}"))?;
    let report = String::from_utf8_lossy(&output.stderr).into_owned();
    if !output.status.success() {
        return Err(format!("ffmpeg failed: {}", report.trim()));
    }
    Ok(report)
}

/// Cuts the silence before the sound (it must be heard the moment a key is pressed), keeps
/// at most `longest` seconds with a short fade at the end, and writes a small mono MP3.
/// Returns its length in seconds and the gain that brings it to the common peak.
fn trim_sound_effect(raw: &Path, out: &Path, longest: f64) -> Result<(f64, f64), String> {
    let trimmed = out.with_extension("trim.wav");
    let path = |p: &Path| p.to_string_lossy().into_owned();
    let cut = format!(
        "silenceremove=start_periods=1:start_duration=0:start_threshold={SFX_START_DB}dB:detection=peak,asetpts=PTS-STARTPTS,atrim=end={longest}"
    );
    run_ffmpeg(&[
        "-v",
        "error",
        "-y",
        "-i",
        &path(raw),
        "-af",
        &cut,
        "-ac",
        "1",
        "-ar",
        "44100",
        "-c:a",
        "pcm_s16le",
        &path(&trimmed),
    ])?;
    let measured = run_ffmpeg(&[
        "-hide_banner",
        "-nostats",
        "-i",
        &path(&trimmed),
        "-af",
        "volumedetect",
        "-f",
        "null",
        "-",
    ]);
    let stats = measured.and_then(|report| {
        volume_stats(&report).ok_or_else(|| format!("{} is silent", raw.display()))
    });
    let (samples, peak) = match stats {
        Ok(stats) => stats,
        Err(e) => {
            let _ = std::fs::remove_file(&trimmed);
            return Err(e);
        }
    };
    let seconds = samples as f64 / 44_100.0;
    let fade = format!("afade=t=out:st={:.3}:d=0.03", (seconds - 0.03).max(0.0));
    let encoded = run_ffmpeg(&[
        "-v",
        "error",
        "-y",
        "-i",
        &path(&trimmed),
        "-af",
        &fade,
        "-ac",
        "1",
        "-c:a",
        "libmp3lame",
        "-b:a",
        "64k",
        &path(out),
    ]);
    let _ = std::fs::remove_file(&trimmed);
    encoded?;
    Ok(((seconds * 1000.0).round() / 1000.0, peak_gain(peak)))
}

/// The sound effects in `out` (web/public/sfx/) with `manifest.json`. ElevenLabs' answers are
/// kept in `raw` (not committed), so `--reprocess` can trim them again without paying again.
async fn sound_effects(
    providers: &Providers,
    out: &Path,
    raw: &Path,
    force: bool,
    reprocess: bool,
) -> Result<(), String> {
    run_ffmpeg(&["-version"]).map_err(|e| format!("sound effects need ffmpeg: {e}"))?;
    for dir in [out, raw] {
        std::fs::create_dir_all(dir)
            .map_err(|e| format!("could not create {}: {e}", dir.display()))?;
    }
    let raw_file = |name: &str| raw.join(format!("{name}.mp3"));
    let wanted: Vec<_> = SOUND_EFFECTS
        .iter()
        .filter(|(name, ..)| !reprocess && (force || !raw_file(name).exists()))
        .collect();
    if !wanted.is_empty() {
        if !providers.can_compose() {
            println!("sound effects need ELEVENLABS_API_KEY: nothing was made");
            return Ok(());
        }
        let total: f64 = wanted.iter().map(|(_, asked, ..)| asked).sum();
        println!(
            "{} sound effects from ElevenLabs ({}), {total} s in all: about {} credits",
            wanted.len(),
            providers.sfx_model,
            (total * SFX_CREDITS_PER_SECOND).round()
        );
        // All at once: the gate lets no more than ELEVENLABS_MAX_CONCURRENCY reach ElevenLabs.
        let mut jobs = tokio::task::JoinSet::new();
        for &(name, seconds, _, prompt) in wanted {
            let providers = providers.clone();
            jobs.spawn(async move {
                let started = Instant::now();
                let made = providers.sound_effect(prompt, seconds).await;
                (name, started, made)
            });
        }
        let mut failed = Vec::new();
        while let Some(joined) = jobs.join_next().await {
            let (name, started, made) = joined.map_err(|e| e.to_string())?;
            match made {
                Ok(audio) => {
                    write(&raw_file(name), &audio)?;
                    println!(
                        "    {name}: {} s · {} kB",
                        seconds(started),
                        audio.len() / 1000
                    );
                }
                Err(e) => {
                    println!("    {name}: FAILED {e}");
                    failed.push(name);
                }
            }
        }
        if !failed.is_empty() {
            println!(
                "not made: {}; run this again to try those (the others are kept)",
                failed.join(", ")
            );
        }
    }
    let mut sounds = Vec::new();
    for &(name, _, longest, _) in &SOUND_EFFECTS {
        let source = raw_file(name);
        if !source.exists() {
            println!("    {name}: no sound yet; the game makes its own for it");
            continue;
        }
        let file = format!("{name}.mp3");
        let (seconds, gain) = trim_sound_effect(&source, &out.join(&file), longest)?;
        let kb = std::fs::metadata(out.join(&file)).map_or(0, |m| m.len()) / 1000;
        println!("    {name}: {seconds} s · {kb} kB · gain {gain}");
        sounds.push(json!({ "name": name, "file": file, "seconds": seconds, "gain": gain }));
    }
    let manifest_path = out.join("manifest.json");
    let manifest = json!({ "model": providers.sfx_model, "sounds": sounds });
    write(
        &manifest_path,
        &serde_json::to_vec_pretty(&manifest).unwrap(),
    )?;
    println!("manifest: {}", manifest_path.display());
    Ok(())
}

/// Every line and voice the announcer can need, made now so that nothing is made on stage.
async fn commentary(providers: &Providers, data_dir: &Path, force: bool) -> Result<(), String> {
    say_missing(providers);
    if !providers.can_plan() && !providers.can_speak() {
        println!("nothing to make yet: add the keys to .env and run this again");
        return Ok(());
    }
    if !providers.can_speak() {
        println!("no voice will be made: lines only");
    }
    if force {
        let _ = std::fs::remove_dir_all(data_dir.join("commentary"));
    }
    let store = Store::new(data_dir);
    let announcer = Announcer::default();
    let mut built_in = 0;
    for moment in Moment::ALL {
        for variant in 0..VARIANTS {
            let slot = Slot { moment, variant };
            let started = Instant::now();
            let line = announcer.line(&store, providers, slot).await?;
            built_in += usize::from(line == Announcer::built_in(slot));
            let mut voiced = "no voice";
            if providers.can_speak() {
                voiced = "voice already there";
                if announcer.claim_voice(&store, slot).await {
                    announcer.voice(&store, providers, slot, &line).await?;
                    voiced = "voice made";
                }
            }
            println!(
                "  {:<10} {} s · {voiced} · {line}",
                slot.name(),
                seconds(started)
            );
        }
    }
    println!("kept in {}", data_dir.join("commentary").display());
    if built_in > 0 {
        println!(
            "{built_in} of these are built-in lines, because Claude could not write them. \
             When Claude works, `just warm-commentary --force` writes them all again."
        );
    }
    Ok(())
}

/// One level (the song's brief and its boss) from Tencent alone, through OpenRouter: the
/// JSON as the game will use it, how long it took, and what it cost. One request.
async fn tencent(providers: &Providers, prompt: &str) -> Result<(), String> {
    if !providers.has_tencent() {
        return Err("OPENROUTER_API_KEY is not set".into());
    }
    let only = providers.only_tencent();
    println!("asking {} through OpenRouter: {prompt}", only.tencent_model);
    let made = only.level_traced(prompt).await?;
    let boss = match &made.value.boss {
        Ok(boss) => json!(boss),
        Err(why) => json!({ "refused": why }),
    };
    let shown = json!({ "plan": made.value.plan, "boss": boss });
    println!(
        "{}",
        serde_json::to_string_pretty(&shown).map_err(|e| e.to_string())?
    );
    println!("time: {:.2} s", made.seconds);
    match only.tencent_usage() {
        Some(usage) => {
            println!(
                "tokens: {} in, {} out",
                usage.prompt_tokens, usage.completion_tokens
            );
            match usage.cost_usd {
                Some(cost) => println!("cost, as OpenRouter counted it: ${cost:.6}"),
                None => println!("cost: OpenRouter did not say"),
            }
        }
        None => println!("tokens and cost: OpenRouter did not say"),
    }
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
            check(&providers);
            Ok(())
        }
        Some("smoke") => {
            let prompt = args.get(1).filter(|a| !a.starts_with("--")).map(String::as_str).unwrap_or(SMOKE_PROMPT);
            match ai::clean_prompt(prompt) {
                Some(prompt) => {
                    let models = args.iter().position(|a| a == "--models").and_then(|i| args.get(i + 1)).map_or(COMPARE_MODELS, String::as_str);
                    let models: Vec<String> = models.split(',').map(|m| m.trim().to_string()).filter(|m| !m.is_empty()).collect();
                    smoke(&providers, &prompt, &models, flag("--skip-claude"), flag("--skip-gemini"), &option("--out").unwrap_or_else(|| "fixtures/ai-smoke".into())).await
                }
                None => Err(format!("the prompt must be 1 to {} characters", ai::MAX_PROMPT_CHARS)),
            }
        }
        // beatmint-ai tencent-raw <model> <prompt>: one JSON line with the reply as it came.
        Some("tencent-raw") => match (args.get(1), args.get(2)) {
            (Some(model), Some(prompt)) => {
                let row = match providers.tencent_level_raw(model, prompt).await {
                    Ok((reply, seconds, usage)) => json!({ "model": model, "prompt": prompt, "seconds": seconds, "usage": usage, "reply": serde_json::from_str::<Value>(&reply).unwrap_or(json!(reply)) }),
                    Err(e) => json!({ "model": model, "prompt": prompt, "error": e }),
                };
                println!("{row}");
                Ok(())
            }
            _ => Err("usage: beatmint-ai tencent-raw <model> <prompt>".into()),
        },
        Some("tencent") => {
            let prompt = args.get(1).map(String::as_str).unwrap_or(BOSS_PROMPT);
            match ai::clean_prompt(prompt) {
                Some(prompt) => tencent(&providers, &prompt).await,
                None => Err(format!("the prompt must be 1 to {} characters", ai::MAX_PROMPT_CHARS)),
            }
        }
        Some("boss") => {
            let prompt = args.get(1).filter(|a| !a.starts_with("--")).map(String::as_str).unwrap_or(BOSS_PROMPT);
            match ai::clean_prompt(prompt) {
                Some(prompt) => boss_smoke(&providers, &prompt, &option("--out").unwrap_or_else(|| "fixtures/boss-smoke".into())).await,
                None => Err(format!("the prompt must be 1 to {} characters", ai::MAX_PROMPT_CHARS)),
            }
        }
        Some("credits") => match providers.eleven_usage().await {
            Ok(usage) => {
                println!(
                    "ElevenLabs usage counter (character_count): {} of {} this billing period",
                    usage.character_count, usage.character_limit
                );
                Ok(())
            }
            Err(e) => Err(e),
        },
        Some("gemini-timing") => {
            let text = |name: &str| args.iter().position(|a| a == name).and_then(|i| args.get(i + 1)).cloned();
            let efforts: Vec<String> = text("--efforts").unwrap_or_else(|| "default,low".into()).split(',').map(|e| e.trim().to_string()).filter(|e| !e.is_empty()).collect();
            let rounds = text("--rounds").and_then(|n| n.parse().ok()).unwrap_or(1);
            let pause = text("--pause").and_then(|n| n.parse().ok()).unwrap_or(4);
            gemini_timing(&providers, &efforts, rounds, Duration::from_secs(pause)).await
        }
        Some("fallbacks") => {
            let out = option("--out").unwrap_or_else(|| "web/public/fallback".into());
            match flag("--rechart") {
                true => rechart_fallbacks(&out),
                false => fallbacks(&providers, &out, flag("--force")).await,
            }
        }
        Some("sfx") => {
            let out = option("--out").unwrap_or_else(|| "web/public/sfx".into());
            let raw = option("--raw").unwrap_or_else(|| "fixtures/sfx-raw".into());
            sound_effects(&providers, &out, &raw, flag("--force"), flag("--reprocess")).await
        }
        Some("commentary") => {
            let data_dir = option("--data").or_else(|| std::env::var("DATA_DIR").ok().filter(|v| !v.trim().is_empty()).map(PathBuf::from)).unwrap_or_else(|| "data".into());
            commentary(&providers, &data_dir, flag("--force")).await
        }
        _ => Err("usage: beatmint-ai check | credits | smoke [prompt] [--skip-gemini] [--skip-claude] [--models a,b] [--out dir] | boss [prompt] [--out dir] | gemini-timing [--efforts default,low] [--rounds n] [--pause s] | fallbacks [--force | --rechart] [--out dir] | commentary [--force] [--data dir] | sfx [--force | --reprocess] [--out dir] [--raw dir]".into()),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("FAILED: {error}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_sound_effect_is_short_and_in_the_apis_range() {
        let (shortest, longest) = beatmint_server::providers::SFX_SECONDS;
        for (name, asked, kept, prompt) in SOUND_EFFECTS {
            assert!((shortest..=longest).contains(&asked), "{name}");
            let limit = if name.starts_with("boss-rage") || name == "boss-defeated" {
                2.0
            } else {
                0.5
            };
            assert!(kept <= limit && asked <= limit, "{name}");
            assert!(prompt.contains("8-bit"), "{name}");
        }
        let seconds: f64 = SOUND_EFFECTS.iter().map(|(_, asked, ..)| asked).sum();
        assert_eq!(seconds * SFX_CREDITS_PER_SECOND, 280.0);
    }

    #[test]
    fn volumedetect_is_read_and_sounds_are_brought_to_one_peak() {
        let report = "[Parsed_volumedetect_0 @ 0x1] n_samples: 22050\n[Parsed_volumedetect_0 @ 0x1] mean_volume: -20.4 dB\n[Parsed_volumedetect_0 @ 0x1] max_volume: -9.0 dB\n";
        assert_eq!(volume_stats(report), Some((22050, -9.0)));
        let twice = format!("[Parsed_volumedetect_0 @ 0x0] n_samples: 0\n{report}");
        assert_eq!(volume_stats(&twice), Some((22050, -9.0)));
        assert_eq!(volume_stats("max_volume: -inf dB\nn_samples: 10"), None);
        assert_eq!(volume_stats("n_samples: 0\nmax_volume: -1.0 dB"), None);
        assert_eq!(peak_gain(-9.0), 1.995);
        assert_eq!(peak_gain(-3.0), 1.0);
        assert_eq!(peak_gain(0.0), 0.708);
        assert_eq!(peak_gain(-60.0), 4.0);
        assert_eq!(peak_gain(30.0), 0.25);
    }

    /// A tone after 0.3 s of silence, as a raw answer might start: the silence is cut and
    /// the tone kept up to the limit.
    #[test]
    fn the_silence_before_a_sound_is_cut_and_its_length_capped() {
        if run_ffmpeg(&["-version"]).is_err() {
            eprintln!("skipped: ffmpeg is not installed");
            return;
        }
        let dir = PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../target/tmp"))
            .join(format!("sfx-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let raw = dir.join("raw.mp3");
        run_ffmpeg(&[
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=44100:cl=mono:d=0.3",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=880:sample_rate=44100:duration=1.2",
            "-filter_complex",
            "[0][1]concat=n=2:v=0:a=1,volume=4",
            "-c:a",
            "libmp3lame",
            "-b:a",
            "128k",
            raw.to_str().unwrap(),
        ])
        .unwrap();
        let out = dir.join("hit.mp3");
        let (seconds, gain) = trim_sound_effect(&raw, &out, 0.5).unwrap();
        assert!(seconds > 0.45 && seconds <= 0.5, "{seconds} s");
        // ffmpeg's sine is 1/8 loud, 4 times that peaks near -6 dB: about 3 dB to go.
        assert!(gain > 1.2 && gain < 1.7, "gain {gain}");
        // Decoded again, the tone is there within the first 30 ms (an MP3 decoder adds about
        // 25 ms of its own; the game skips that when it loads the file).
        let decoded = Command::new(ffmpeg_program())
            .args([
                "-v",
                "error",
                "-i",
                out.to_str().unwrap(),
                "-f",
                "s16le",
                "-ac",
                "1",
                "-ar",
                "44100",
                "-",
            ])
            .output()
            .unwrap()
            .stdout;
        let first_loud = decoded
            .as_chunks::<2>()
            .0
            .iter()
            .position(|pair| i16::from_le_bytes(*pair).unsigned_abs() > 3000)
            .unwrap();
        assert!(
            first_loud < 44_100 * 30 / 1000,
            "the tone starts after {first_loud} samples"
        );
        assert!(
            !dir.join("hit.trim.wav").exists(),
            "the working file is removed"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
