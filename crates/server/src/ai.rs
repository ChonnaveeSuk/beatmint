//! Turning a prompt into a song, and a result into a line of commentary.
//!
//! Only the mock provider exists so far (`MOCK_AI=1`): it calls nothing outside the server,
//! so the whole create flow can be built and tested without API keys. Its music is a
//! synthesised test loop, not something to put on stage.

use alloy_primitives::keccak256;
use beatmint_engine::Difficulty;
use serde::{Deserialize, Serialize};

pub const MAX_PROMPT_CHARS: usize = 300;
const SAMPLE_RATE: u32 = 22_050;
const SONG_SECONDS: u32 = 32;

/// What the language model decides before any music is made.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SongPlan {
    pub id: String,
    pub title: String,
    pub difficulty: Difficulty,
    pub music_prompt: String,
    pub bpm: u32,
    /// True when no real model or music service was involved.
    pub mock: bool,
}

/// Trimmed, control characters removed, runs of whitespace collapsed. None if nothing is left
/// or it is too long.
pub fn clean_prompt(raw: &str) -> Option<String> {
    let words: Vec<String> = raw
        .split_whitespace()
        .map(|word| word.chars().filter(|c| !c.is_control()).collect::<String>())
        .filter(|word| !word.is_empty())
        .collect();
    let prompt = words.join(" ");
    let length = prompt.chars().count();
    (1..=MAX_PROMPT_CHARS).contains(&length).then_some(prompt)
}

/// Same prompt, same id: generated songs are cached under it.
pub fn song_id(prompt: &str) -> String {
    let hash = keccak256(prompt.to_lowercase().as_bytes());
    hash[..16].iter().map(|b| format!("{b:02x}")).collect()
}

pub fn is_song_id(text: &str) -> bool {
    text.len() == 32 && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn mentions(prompt: &str, words: &[&str]) -> bool {
    let lower = prompt.to_lowercase();
    words.iter().any(|word| lower.contains(word))
}

/// Stands in for the language model: reads tempo and difficulty hints out of the prompt.
pub fn mock_plan(prompt: &str) -> SongPlan {
    let id = song_id(prompt);
    let seed = u32::from_str_radix(&id[..8], 16).unwrap_or(0);
    let fast = mentions(
        prompt,
        &["fast", "edm", "rave", "drum and bass", "เร็ว", "มันส์", "ซิ่ง"],
    );
    let slow = mentions(
        prompt,
        &["slow", "lofi", "lo-fi", "chill", "ช้า", "ชิล", "เศร้า"],
    );
    let bpm = match (fast, slow) {
        (true, false) => 150 + seed % 16,
        (false, true) => 84 + seed % 12,
        _ => 108 + seed % 28,
    };
    let difficulty = if mentions(prompt, &["hard", "ยาก", "โหด"]) {
        Difficulty::Hard
    } else if mentions(prompt, &["easy", "ง่าย", "เด็ก"]) {
        Difficulty::Easy
    } else {
        Difficulty::Normal
    };
    let title: String = prompt.chars().take(40).collect();
    SongPlan {
        id,
        title,
        difficulty,
        music_prompt: format!("instrumental, {bpm} BPM, clear drums, {prompt}"),
        bpm,
        mock: true,
    }
}

struct Noise(u32);

impl Noise {
    /// Uniform in -1.0..1.0, the same sequence on every machine.
    fn next(&mut self) -> f32 {
        self.0 = self.0.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        (self.0 >> 8) as f32 / 8_388_608.0 - 1.0
    }
}

/// Adds `voice(seconds since the hit)` to the mix for `length` seconds from `start`.
fn add(mix: &mut [f32], start: f32, length: f32, mut voice: impl FnMut(f32) -> f32) {
    let first = (start * SAMPLE_RATE as f32) as usize;
    let count = (length * SAMPLE_RATE as f32) as usize;
    for (i, sample) in mix.iter_mut().skip(first).take(count).enumerate() {
        *sample += voice(i as f32 / SAMPLE_RATE as f32);
    }
}

/// Stands in for the music service: a drum, bass and lead loop at the plan's tempo, as a
/// 16-bit mono WAV. Deterministic, so a prompt always produces the same file.
pub fn mock_song(plan: &SongPlan) -> Vec<u8> {
    use std::f32::consts::TAU;
    let mut mix = vec![0.0f32; (SAMPLE_RATE * SONG_SECONDS) as usize];
    let seed = u32::from_str_radix(&plan.id[8..16], 16).unwrap_or(1);
    let mut noise = Noise(seed | 1);
    let beat = 60.0 / plan.bpm as f32;
    // A minor pentatonic, two octaves, as semitones above A2 (110 Hz).
    const SCALE: [i32; 8] = [0, 3, 5, 7, 10, 12, 15, 17];
    const ROOTS: [i32; 4] = [0, -4, -7, -2];
    let pitch = |semitones: i32, base: f32| base * 2f32.powf(semitones as f32 / 12.0);
    let lead_in = 1.0;
    let mut pattern = seed;
    let mut step = 0u32;
    loop {
        // One step is an eighth note.
        let at = lead_in + step as f32 * beat / 2.0;
        if at + 1.0 > SONG_SECONDS as f32 {
            break;
        }
        let bar = (step / 8) as usize;
        let in_bar = step % 8;
        if in_bar.is_multiple_of(2) {
            add(&mut mix, at, 0.18, |t| {
                (TAU * (50.0 * t + 70.0 * 0.04 * (1.0 - (-t / 0.04).exp()))).sin()
                    * (-t / 0.06).exp()
                    * 0.9
            });
        }
        if in_bar == 2 || in_bar == 6 {
            add(&mut mix, at, 0.12, |t| {
                noise.next() * (-t / 0.035).exp() * 0.45
            });
        }
        if in_bar % 2 == 1 {
            add(&mut mix, at, 0.04, |t| {
                noise.next() * (-t / 0.01).exp() * 0.15
            });
        }
        let bass = pitch(ROOTS[bar % ROOTS.len()], 55.0);
        add(&mut mix, at, beat * 0.45, |t| {
            (TAU * bass * t).sin().signum()
                * 0.5
                * (TAU * bass * t).sin().abs().sqrt()
                * (-t / 0.2).exp()
                * 0.35
        });
        pattern = pattern.wrapping_mul(1_103_515_245).wrapping_add(12_345);
        // The lead rests for the first two bars and on roughly a third of the steps after that.
        if bar >= 2 && !(pattern >> 16).is_multiple_of(3) {
            let note = pitch(
                ROOTS[bar % ROOTS.len()] + SCALE[((pattern >> 20) % 8) as usize],
                220.0,
            );
            add(&mut mix, at, beat * 0.5, |t| {
                ((TAU * note * t).sin() + 0.3 * (TAU * note * 2.0 * t).sin())
                    * (-t / 0.15).exp()
                    * 0.22
            });
        }
        step += 1;
    }

    let peak = mix.iter().fold(0.0f32, |max, s| max.max(s.abs())).max(1e-6);
    let data_bytes = (mix.len() * 2) as u32;
    let mut wav = Vec::with_capacity(44 + data_bytes as usize);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + data_bytes).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
    wav.extend_from_slice(&1u16.to_le_bytes()); // mono
    wav.extend_from_slice(&SAMPLE_RATE.to_le_bytes());
    wav.extend_from_slice(&(SAMPLE_RATE * 2).to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_bytes.to_le_bytes());
    for sample in mix {
        wav.extend_from_slice(&((sample / peak * 0.89 * 32767.0) as i16).to_le_bytes());
    }
    wav
}

/// Stands in for the commentator: one line picked by how the run went.
pub fn mock_commentary(title: &str, accuracy_bp: u32, max_combo: u32, miss: u32) -> String {
    if miss == 0 && accuracy_bp >= 9500 {
        format!("ไร้ที่ติ! \"{title}\" ไม่พลาดสักโน้ต คอมโบ {max_combo} รวด")
    } else if accuracy_bp >= 9000 {
        format!("ฝีมือระดับเซียน คอมโบสูงสุด {max_combo} ใน \"{title}\" พลาดแค่ {miss} โน้ต")
    } else if accuracy_bp >= 7000 {
        format!("เล่นได้ดี! คอมโบ {max_combo} อีกนิดเดียวก็ขึ้นอันดับบนของ \"{title}\"")
    } else if accuracy_bp >= 4000 {
        format!("จังหวะเริ่มมา ลองอีกรอบ \"{title}\" ยังรออยู่")
    } else {
        format!("\"{title}\" โหดใช่ไหม ลองลดความยากหรือ calibrate เสียงก่อนรอบหน้า")
    }
}

/// Built-in announcements of a new leader, for the host screen.
pub fn mock_leader_line(variant: u32) -> &'static str {
    const LINES: [&str; 3] = [
        "มีแชมป์คนใหม่แล้ว ใครจะโค่นได้บ้าง",
        "อันดับหนึ่งเปลี่ยนมือแล้ว!",
        "บัลลังก์มีเจ้าของใหม่ มาชิงกันเลย",
    ];
    LINES[variant as usize % LINES.len()]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prompts_are_cleaned_and_bounded() {
        assert_eq!(
            clean_prompt("  synthwave \n\t night  drive "),
            Some("synthwave night drive".into())
        );
        assert_eq!(clean_prompt("   "), None);
        assert_eq!(clean_prompt("a\u{0}b"), Some("ab".into()));
        assert!(clean_prompt(&"ก".repeat(MAX_PROMPT_CHARS)).is_some());
        assert!(clean_prompt(&"ก".repeat(MAX_PROMPT_CHARS + 1)).is_none());
    }

    #[test]
    fn the_same_prompt_gets_the_same_id_whatever_its_case() {
        assert_eq!(song_id("Night Drive"), song_id("night drive"));
        assert_ne!(song_id("night drive"), song_id("night drives"));
        assert!(is_song_id(&song_id("x")));
        assert!(!is_song_id("../../etc/passwd"));
        assert!(!is_song_id(&"A".repeat(32)));
    }

    #[test]
    fn the_plan_follows_hints_in_the_prompt() {
        let fast = mock_plan("fast edm โหด");
        assert!((150..166).contains(&fast.bpm));
        assert_eq!(fast.difficulty, Difficulty::Hard);
        let slow = mock_plan("lofi ง่าย");
        assert!((84..96).contains(&slow.bpm));
        assert_eq!(slow.difficulty, Difficulty::Easy);
        let plain = mock_plan("เพลงแมวเต้น");
        assert!((108..136).contains(&plain.bpm));
        assert_eq!(plain.difficulty, Difficulty::Normal);
        assert!(plain.mock);
    }

    #[test]
    fn long_thai_prompts_make_a_title_without_splitting_a_character() {
        let plan = mock_plan(&"เพลง".repeat(40));
        assert_eq!(plan.title.chars().count(), 40);
    }

    #[test]
    fn the_song_is_a_valid_wav_and_always_the_same() {
        let plan = mock_plan("night drive");
        let wav = mock_song(&plan);
        assert_eq!(&wav[..4], b"RIFF");
        assert_eq!(&wav[8..12], b"WAVE");
        assert_eq!(wav.len(), 44 + (SAMPLE_RATE * SONG_SECONDS * 2) as usize);
        assert_eq!(
            u32::from_le_bytes(wav[4..8].try_into().unwrap()) as usize,
            wav.len() - 8
        );
        assert_eq!(wav, mock_song(&plan));
        let loud = wav[44..]
            .chunks(2)
            .filter(|s| i16::from_le_bytes([s[0], s[1]]).unsigned_abs() > 8000)
            .count();
        assert!(loud > 1000, "the song is nearly silent");
    }

    #[test]
    fn the_engine_finds_the_songs_tempo_and_enough_notes() {
        let plan = mock_plan("night drive");
        let wav = mock_song(&plan);
        let pcm: Vec<f32> = wav[44..]
            .chunks(2)
            .map(|s| i16::from_le_bytes([s[0], s[1]]) as f32 / 32768.0)
            .collect();
        let beatmap = beatmint_engine::generate(&pcm, SAMPLE_RATE, Difficulty::Normal).unwrap();
        assert!(
            beatmap.notes.len() >= 30,
            "only {} notes",
            beatmap.notes.len()
        );
        let bpm = beatmap.bpm_x100 as f32 / 100.0;
        let ratio = bpm / plan.bpm as f32;
        assert!(
            [0.5, 1.0, 2.0].iter().any(|k| (ratio - k).abs() < 0.03),
            "engine heard {bpm} BPM for a {} BPM song",
            plan.bpm
        );
    }

    #[test]
    fn commentary_matches_the_run() {
        assert!(mock_commentary("X", 9800, 120, 0).contains("ไร้ที่ติ"));
        assert!(mock_commentary("X", 9800, 120, 2).contains("เซียน"));
        assert!(mock_commentary("X", 7500, 40, 9).contains("เล่นได้ดี"));
        assert!(mock_commentary("X", 1000, 3, 80).contains("calibrate"));
    }
}
