//! Turning a prompt into a song, and a result into a line of commentary.
//!
//! Everything here works without calling anything outside the server. The mock provider
//! (`MOCK_AI=1`) lets the whole create flow be built and tested without API keys; its music
//! is a synthesised test loop, not something to put on stage. The fallbacks (`fallback_plan`,
//! `canned_line`) stand in for the language model alone when it cannot be used, so the real
//! music and voice services still get something good to work from.

use crate::providers::Moment;
use alloy_primitives::keccak256;
use beatmint_engine::Difficulty;
use serde::{Deserialize, Serialize};
use unicode_segmentation::UnicodeSegmentation;

pub const MAX_PROMPT_CHARS: usize = 300;
/// The longest title of a level made from a prompt, in letters as a reader counts them
/// (see [`letters`]).
pub const MAX_PLAN_TITLE_CHARS: usize = 40;
/// Characters and words a level's title never has: they are what a reply that has leaked
/// its own JSON into the title looks like ("...','difficulty':'easy").
const TITLE_BAD_CHARS: [char; 5] = ['\'', '"', '{', '}', ':'];
const TITLE_BAD_WORDS: [&str; 3] = ["difficulty", "bpm", "title"];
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
    /// True when the language model could not be used and the built-in rewrite of the
    /// prompt went to the real music service instead.
    #[serde(default)]
    pub fallback: bool,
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

/// The length of a text as a reader sees it: grapheme clusters, not `char`s. A Thai
/// consonant with a vowel above or below it and a tone mark is one letter here, where
/// `chars().count()` says three, which made Thai text hit every limit about a quarter
/// too early. Every limit on a title, a name or a spoken line is counted with this.
pub fn letters(text: &str) -> usize {
    text.graphemes(true).count()
}

/// The first `most` letters of a text, never cutting a letter from its marks.
pub fn first_letters(text: &str, most: usize) -> String {
    text.graphemes(true).take(most).collect()
}

/// Why a title written by a language model cannot be used, or `None` when it can. The
/// title goes into the level's NFT metadata, so it is checked before anything keeps it.
pub fn title_fault(title: &str) -> Option<String> {
    let length = letters(title);
    if title.trim().is_empty() {
        return Some("it is empty".into());
    }
    if length > MAX_PLAN_TITLE_CHARS {
        return Some(format!(
            "it is {length} letters long (at most {MAX_PLAN_TITLE_CHARS})"
        ));
    }
    if let Some(bad) = title
        .chars()
        .find(|c| TITLE_BAD_CHARS.contains(c) || c.is_control())
    {
        return Some(format!("it has the character {bad:?}"));
    }
    let lower = title.to_lowercase();
    TITLE_BAD_WORDS
        .into_iter()
        .find(|word| lower.contains(word))
        .map(|word| format!("it has the word \"{word}\""))
}

/// A title made from the player's own prompt: its first 40 characters, without the
/// characters a title never has. The words are the player's, so none is refused.
pub fn title_from_prompt(prompt: &str) -> String {
    let kept: String = prompt
        .chars()
        .map(|c| match TITLE_BAD_CHARS.contains(&c) || c.is_control() {
            true => ' ',
            false => c,
        })
        .collect();
    let words: Vec<&str> = kept.split_whitespace().collect();
    let title = first_letters(&words.join(" "), MAX_PLAN_TITLE_CHARS);
    match title.trim() {
        "" => "BeatMint level".to_string(),
        title => title.to_string(),
    }
}

/// `title` if it is fit to be a level's title, else the title made from `prompt`.
pub fn safe_title(title: &str, prompt: &str) -> String {
    let title = title.trim();
    match title_fault(title) {
        None => title.to_string(),
        Some(fault) => {
            let instead = title_from_prompt(prompt);
            eprintln!(
                "FALLBACK: the title from the language model was refused ({fault}); using \"{instead}\""
            );
            instead
        }
    }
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
    let title = first_letters(prompt, MAX_PLAN_TITLE_CHARS);
    SongPlan {
        id,
        title,
        difficulty,
        music_prompt: format!("instrumental, {bpm} BPM, clear drums, {prompt}"),
        bpm,
        mock: true,
        fallback: false,
    }
}

/// A kind of music the built-in rewrite knows: words that name it in Thai or English, how to
/// describe it to the music service, and its usual tempo.
struct Style {
    words: &'static [&'static str],
    brief: &'static str,
    bpm: u32,
}

const STYLES: [Style; 20] = [
    Style {
        words: &["หมอลำ", "mor lam", "molam", "อีสาน"],
        brief: "Thai mor lam (Isan folk dance music) with khaen mouth organ riffs and bright phin lute",
        bpm: 130,
    },
    Style {
        words: &["ลูกทุ่ง", "luk thung", "lukthung", "งานวัด"],
        brief: "Thai luk thung (Thai country music) with brass stabs, electric organ and a lively cha-cha groove",
        bpm: 122,
    },
    Style {
        words: &["synthwave", "retrowave", "ซินธ์", "outrun", "80s"],
        brief: "synthwave with analog synth arpeggios, gated reverb drums and a driving bassline",
        bpm: 118,
    },
    Style {
        words: &["cyberpunk", "ไซเบอร์"],
        brief: "dark cyberpunk electronic music with gritty bass and glitchy synths",
        bpm: 128,
    },
    Style {
        words: &["drum and bass", "dnb", "jungle"],
        brief: "drum and bass with fast breakbeats and deep sub bass",
        bpm: 172,
    },
    Style {
        words: &["dubstep", "ดั๊บสเต็ป"],
        brief: "dubstep with heavy wobble bass and half-time drums",
        bpm: 140,
    },
    Style {
        words: &["techno", "house", "เทคโน", "เฮาส์"],
        brief: "house and techno with a four-on-the-floor kick and hypnotic synth stabs",
        bpm: 126,
    },
    Style {
        words: &["edm", "rave", "แดนซ์", "dance", "ตื๊ด", "สายย่อ"],
        brief: "festival EDM with big saw synth leads, risers and a four-on-the-floor kick",
        bpm: 132,
    },
    Style {
        words: &["lofi", "lo-fi", "โลไฟ"],
        brief: "lo-fi hip hop with dusty boom-bap drums, warm electric piano and vinyl crackle",
        bpm: 82,
    },
    Style {
        words: &[
            "trap",
            "แทร็ป",
            "hip hop",
            "hiphop",
            "ฮิปฮอป",
            "rap",
            "แร็พ",
            "แร็ป",
        ],
        brief: "trap hip hop with booming 808 bass, crisp snares and rolling hi-hats",
        bpm: 140,
    },
    Style {
        words: &["metal", "เมทัล"],
        brief: "heavy metal with distorted guitar riffs and double-kick drums",
        bpm: 160,
    },
    Style {
        words: &["rock", "ร็อก", "ร็อค", "punk", "พังก์"],
        brief: "energetic rock with overdriven guitars, bass and a hard-hitting drum kit",
        bpm: 140,
    },
    Style {
        words: &[
            "8-bit",
            "8bit",
            "chiptune",
            "arcade",
            "อาร์เคด",
            "เกม",
            "game",
        ],
        brief: "8-bit chiptune arcade game music with square-wave leads and fast arpeggios",
        bpm: 140,
    },
    Style {
        words: &["jazz", "แจ๊ส", "swing"],
        brief: "upbeat jazz with walking bass, piano, brass and brushed swing drums",
        bpm: 126,
    },
    Style {
        words: &["funk", "ฟังก์", "disco", "ดิสโก้"],
        brief: "funky disco with slap bass, rhythm guitar and a four-on-the-floor beat",
        bpm: 116,
    },
    Style {
        words: &["reggae", "เร็กเก้", "ska", "สกา"],
        brief: "reggae with off-beat guitar skank, deep bass and laid-back drums",
        bpm: 90,
    },
    Style {
        words: &["k-pop", "kpop", "เคป๊อป", "j-pop", "jpop", "anime", "อนิเมะ"],
        brief: "bright, polished pop in the style of an anime opening, with synths and a punchy dance beat",
        bpm: 128,
    },
    Style {
        words: &[
            "orchestra",
            "ออเคสตรา",
            "classical",
            "คลาสสิก",
            "epic",
            "cinematic",
        ],
        brief: "cinematic orchestral music with strings, brass and big percussion hits",
        bpm: 110,
    },
    Style {
        words: &["piano", "เปียโน", "acoustic", "อะคูสติก", "guitar", "กีตาร์"],
        brief: "acoustic music led by piano and guitar with light percussion",
        bpm: 100,
    },
    Style {
        words: &["pop", "ป๊อป", "ป็อป"],
        brief: "catchy modern pop with bright synths and a punchy drum beat",
        bpm: 116,
    },
];

/// Moods and scenes the built-in rewrite can pass on, in the order they are checked.
const MOODS: [(&[&str], &str); 14] = [
    (
        &["กลางคืน", "ดึก", "night", "midnight", "neon", "นีออน"],
        "night-time, neon-lit atmosphere",
    ),
    (&["ฝน", "rain"], "rainy-day mood"),
    (
        &["เศร้า", "เหงา", "อกหัก", "sad", "lonely", "melanchol"],
        "melancholic and bittersweet",
    ),
    (
        &[
            "สนุก",
            "สดใส",
            "ร่าเริง",
            "happy",
            "fun",
            "cheerful",
            "ปาร์ตี้",
            "party",
        ],
        "cheerful, party mood",
    ),
    (
        &["มันส์", "ซิ่ง", "เดือด", "energetic", "intense", "hype"],
        "high-energy and exciting",
    ),
    (
        &["ชิล", "สบาย", "ผ่อนคลาย", "chill", "relax", "calm"],
        "relaxed and mellow",
    ),
    (&["มืด", "dark", "โหด"], "dark and aggressive"),
    (
        &["หลอน", "สยอง", "horror", "spooky", "scary"],
        "eerie and spooky",
    ),
    (
        &["อวกาศ", "ดาว", "space", "galaxy", "cosmic"],
        "spacey and cosmic",
    ),
    (
        &["ทะเล", "ชายหาด", "ซัมเมอร์", "beach", "summer", "tropical"],
        "sunny, tropical feel",
    ),
    (&["น่ารัก", "cute", "kawaii"], "cute and playful"),
    (
        &["ยิ่งใหญ่", "ฮีโร่", "ต่อสู้", "บอส", "heroic", "battle", "boss"],
        "heroic, like a boss battle",
    ),
    (
        &["ขับรถ", "drive", "driving", "ถนน", "แข่ง", "racing"],
        "the feeling of driving fast on an open road",
    ),
    (
        &["อนาคต", "future", "futuristic", "robot", "หุ่นยนต์"],
        "futuristic",
    ),
];

/// The plan when the language model cannot be used: the prompt is read for a style, a speed
/// and a mood it knows, in Thai or English, and a brief for the music service is put together
/// from those. Plain, but the music service still gets a detailed English brief.
pub fn fallback_plan(prompt: &str) -> SongPlan {
    let (music_prompt, bpm, difficulty) = fallback_brief(prompt, true);
    SongPlan {
        id: song_id(prompt),
        title: title_from_prompt(prompt),
        difficulty,
        music_prompt,
        bpm,
        mock: false,
        fallback: true,
    }
}

/// The same brief without the player's own words, for a second try when the music service
/// refuses the first: nobody has checked those words, and they may name an artist or a song.
pub fn fallback_brief_without_the_request(prompt: &str) -> String {
    fallback_brief(prompt, false).0
}

fn fallback_brief(prompt: &str, quote_the_request: bool) -> (String, u32, Difficulty) {
    let style = STYLES.iter().find(|style| mentions(prompt, style.words));
    let fast = mentions(prompt, &["fast", "เร็ว", "ซิ่ง", "มันส์", "เดือด", "รัว"]);
    let slow = mentions(
        prompt,
        &["slow", "ช้า", "ชิล", "chill", "เศร้า", "ผ่อนคลาย", "relax"],
    );
    let usual = style.map_or(120, |style| style.bpm);
    let bpm = match (fast, slow) {
        (true, false) => (usual + 22).min(180),
        (false, true) => usual.saturating_sub(18).max(72),
        _ => usual,
    };
    let difficulty = if mentions(prompt, &["hard", "ยาก", "โหด"]) {
        Difficulty::Hard
    } else if mentions(prompt, &["easy", "ง่าย", "เด็ก"]) {
        Difficulty::Easy
    } else {
        Difficulty::Normal
    };
    let moods: Vec<&str> = MOODS
        .iter()
        .filter(|(words, _)| mentions(prompt, words))
        .map(|(_, mood)| *mood)
        .take(3)
        .collect();
    let mut music_prompt = format!(
        "Instrumental {}, {bpm} BPM, steady tempo from start to finish.",
        style.map_or("upbeat electronic pop with bright synths", |style| style
            .brief)
    );
    if !moods.is_empty() {
        music_prompt.push_str(&format!(" Mood: {}.", moods.join(", ")));
    }
    music_prompt.push_str(
        " Strong, clear drum beat with a punchy kick and snare on every bar and a memorable \
         lead melody, so the rhythm is easy to follow. Starts right away with no long intro. \
         No vocals.",
    );
    if quote_the_request {
        music_prompt.push_str(&format!(" The listener asked for: \"{prompt}\"."));
    }
    (music_prompt, bpm, difficulty)
}

/// The announcer's lines when the language model cannot write them. No numbers and no names,
/// like the model's own, because each is kept and said again for every run of its kind.
pub fn canned_line(moment: Moment, variant: u32) -> &'static str {
    let lines: [&str; 3] = match moment {
        Moment::Flawless => [
            "ไร้ที่ติ! ไม่พลาดสักโน้ต นิ้วทำด้วยอะไรเนี่ย",
            "เพอร์เฟกต์ทั้งเพลง ตู้เกมขอคารวะเลย",
            "สุดยอด! เล่นเนียนจนเพลงยังต้องปรบมือให้",
        ],
        Moment::Great => [
            "ฝีมือระดับเซียน เกือบไร้ที่ติแล้ว",
            "เฉียบมาก! พลาดนิดเดียวเอง รอบหน้าเก็บหมดแน่",
            "จังหวะแม่นสุดๆ อีกนิดเดียวก็เพอร์เฟกต์",
        ],
        Moment::Good => [
            "เล่นได้ดีเลย อีกนิดเดียวก็ขึ้นแท่นแล้ว",
            "จังหวะมาแล้ว! เก็บอีกหน่อยก็ติดอันดับบน",
            "ไม่เลวเลยนะ ลองอีกรอบ รับรองคะแนนพุ่ง",
        ],
        Moment::Fair => [
            "จังหวะเริ่มมาแล้ว อีกรอบเดียวติดแน่",
            "ใช้ได้ๆ วอร์มนิ้วเสร็จแล้ว รอบหน้าเอาจริง",
            "เริ่มจับทางได้แล้ว ลองอีกทีสิ",
        ],
        Moment::Rough => [
            "เพลงนี้โหดใช่ไหมล่ะ สูดหายใจลึกๆ แล้วลองใหม่",
            "ไม่เป็นไร เซียนทุกคนก็เริ่มจากตรงนี้ เอาใหม่!",
            "โน้ตวิ่งเร็วไปหน่อยเนอะ ลองอีกรอบ เดี๋ยวก็ชิน",
        ],
        Moment::NewLeader => [
            "มีแชมป์คนใหม่แล้ว ใครจะโค่นได้บ้าง",
            "อันดับหนึ่งเปลี่ยนมือแล้ว!",
            "บัลลังก์มีเจ้าของใหม่ มาชิงกันเลย",
        ],
    };
    lines[variant as usize % lines.len()]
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
    canned_line(Moment::NewLeader, variant)
}

#[cfg(test)]
pub(crate) mod fallback_tests {
    use super::*;

    #[test]
    fn the_built_in_rewrite_reads_style_speed_and_mood_in_thai_and_english() {
        let plan = fallback_plan("synthwave ขับรถกลางคืน เร็ว มันส์");
        assert!(plan.fallback && !plan.mock);
        assert_eq!(plan.bpm, 140);
        assert!(
            plan.music_prompt.contains("synthwave with analog synth"),
            "{}",
            plan.music_prompt
        );
        assert!(plan.music_prompt.contains("140 BPM"));
        assert!(plan.music_prompt.contains("night-time"));
        assert!(plan.music_prompt.contains("driving fast"));
        assert!(plan.music_prompt.contains("No vocals"));
        assert_eq!(plan.id, song_id("synthwave ขับรถกลางคืน เร็ว มันส์"));

        let molam = fallback_plan("หมอลำ EDM งานวัด");
        assert!(
            molam.music_prompt.contains("mor lam"),
            "{}",
            molam.music_prompt
        );
        let lofi = fallback_plan("lo-fi ฝนตก ชิลๆ อ่านหนังสือ ง่ายๆ");
        assert_eq!(lofi.bpm, 72);
        assert_eq!(lofi.difficulty, Difficulty::Easy);
        assert!(lofi.music_prompt.contains("rainy-day"));
        let hard = fallback_plan("HARD ROCK โหดๆ");
        assert_eq!(hard.difficulty, Difficulty::Hard);
        assert!(hard.music_prompt.contains("rock"));
    }

    /// What `just make-fallbacks` stored as the title of the lo-fi level on 13 Dec 2026:
    /// the first 40 characters of the title in the language model's reply. The reply was
    /// valid JSON; the debris was inside the title's own string, and the cut at 40
    /// characters kept it. (What followed the 40th character was not recorded.)
    pub(crate) const LEAKED_TITLE: &str = "ฝนตกชิลๆ อ่านหนังสือ','difficulty':'easy";

    #[test]
    fn a_title_with_pieces_of_json_in_it_is_replaced_by_one_from_the_prompt() {
        let prompt = "lo-fi ฝนตก ชิลๆ อ่านหนังสือ";
        assert_eq!(LEAKED_TITLE.chars().count(), 40);
        assert_eq!(
            title_fault(LEAKED_TITLE).unwrap(),
            "it has the character '\\''"
        );
        assert_eq!(safe_title(LEAKED_TITLE, prompt), prompt);
        for (bad, why) in [
            ("Night \"Drive\"", "character '\"'"),
            ("{Night Drive}", "character '{'"),
            ("Night Drive}", "character '}'"),
            ("title: Night Drive", "character ':'"),
            ("Night Drive difficulty easy", "word \"difficulty\""),
            ("Night Drive 140 BPM", "word \"bpm\""),
            ("Title Night Drive", "word \"title\""),
            ("Night\nDrive", "character '\\n'"),
            ("   ", "empty"),
            ("ก".repeat(41).as_str(), "41 letters long"),
        ] {
            let fault = title_fault(bad).unwrap_or_else(|| panic!("{bad:?} was accepted"));
            assert!(fault.contains(why), "{bad:?}: {fault}");
            assert_eq!(safe_title(bad, prompt), prompt);
        }
        for good in [
            "ฝนตกชิลๆ อ่านหนังสือ",
            "Night Drive",
            "ลูกทุ่ง-นีออน (2099)!",
            &"ก".repeat(40),
        ] {
            assert_eq!(title_fault(good), None, "{good}");
            assert_eq!(safe_title(&format!(" {good} "), prompt), good);
        }
    }

    /// The lines `just warm-commentary` stored on 13 Dec 2026 (data/commentary), with their
    /// length in chars and in letters. All of them fitted under the old count in chars.
    const STORED_LINES: [(&str, usize, usize); 6] = [
        (
            "จังหวะเริ่มเข้าทางแล้วนะ เกือบจับได้ทั้งเพลงแล้ว มาลองอีกรอบให้มันอยู่กับเรานานกว่านี้ไหม",
            89,
            69,
        ),
        (
            "โห ฝีมือแน่นมาก เกือบไม่พลาดโน้ตเลย ใกล้ท็อปแล้วนะ รอบหน้าไปเอาตำแหน่งนั้นกันเลย",
            80,
            65,
        ),
        (
            "เมื่อกี้นิ้วยังไม่ทันจูนกับจังหวะเลยใช่ไหม ไม่เป็นไร รอบหน้าเราไปด้วยกันอีกที!",
            78,
            58,
        ),
        (
            "เกือบแล้วเพื่อน จังหวะเจอบ้างหลุดบ้าง เดี๋ยวรอบหน้าจับให้อยู่ เอาอีกรอบไหม",
            74,
            58,
        ),
        ("มีแชมป์ใหม่ขึ้นอันดับหนึ่งแล้ว ใครกล้าท้าให้ทันบ้าง", 51, 36),
        ("เพอร์เฟกต์ทั้งเพลง ตู้เกมขอคารวะเลย", 35, 29),
    ];

    #[test]
    fn thai_is_measured_in_letters_as_read_not_in_chars() {
        // A consonant with a vowel above or below and a tone mark is one letter.
        for (text, chars, read_as) in [
            ("ที่", 3, 1),
            ("น้ำ", 3, 1),
            ("กรุ๊ป", 5, 3),
            ("เก่ง", 4, 3),
            ("combo", 5, 5),
        ] {
            assert_eq!(
                (text.chars().count(), letters(text)),
                (chars, read_as),
                "{text}"
            );
        }
        for (line, chars, read_as) in STORED_LINES {
            assert_eq!(
                (line.chars().count(), letters(line)),
                (chars, read_as),
                "{line}"
            );
            // Whatever fitted in chars fits in letters: there are never more letters.
            assert!(crate::boss::fits(line, &crate::boss::LINE_CHARS), "{line}");
        }
        // Five lines of that run were refused at 91 to 109 chars; their text was not kept.
        // The longest stored line with a few more words is in that range: 102 chars is
        // refused by the old count and is 81 letters, well inside the limit of 90.
        let longer = format!("{} เอาอีกรอบเลย", STORED_LINES[0].0);
        assert_eq!((longer.chars().count(), letters(&longer)), (102, 81));
        assert!(crate::boss::fits(&longer, &crate::boss::LINE_CHARS));
        // The limit is still a limit: twice the longest stored line is too long to say.
        let twice = STORED_LINES[0].0.repeat(2);
        assert!(!crate::boss::fits(&twice, &crate::boss::LINE_CHARS));
        // A cut never separates a letter from its marks.
        assert_eq!(first_letters("ที่นี่ดี", 2), "ที่นี่");
        assert_eq!(title_fault(&"ที่".repeat(40)), None);
        assert!(title_fault(&"ที่".repeat(41)).unwrap().contains("41 letters"));
    }

    #[test]
    fn a_title_made_from_the_prompt_is_itself_free_of_those_characters() {
        assert_eq!(
            title_from_prompt("lo-fi: \"rain\" {chill} it's 84 BPM"),
            "lo-fi rain chill it s 84 BPM"
        );
        assert_eq!(title_from_prompt(&"ก".repeat(300)).chars().count(), 40);
        assert_eq!(title_from_prompt("':{}\""), "BeatMint level");
        let from_prompt = fallback_plan("it's \"my\" song: remix").title;
        assert!(
            !from_prompt.contains(['\'', '"', '{', '}', ':']),
            "{from_prompt}"
        );
    }

    #[test]
    fn a_prompt_it_does_not_know_still_gets_a_full_brief() {
        let plan = fallback_plan("เพลงของแมวส้ม");
        assert_eq!(plan.bpm, 120);
        assert_eq!(plan.title, "เพลงของแมวส้ม");
        assert!(
            plan.music_prompt
                .starts_with("Instrumental upbeat electronic pop")
        );
        assert!(plan.music_prompt.contains("เพลงของแมวส้ม"));
        assert!((60..=200).contains(&plan.bpm));
    }

    #[test]
    fn the_second_brief_leaves_only_the_players_words_out() {
        let prompt = "synthwave แบบวงดังวงหนึ่ง เร็ว";
        let full = fallback_plan(prompt).music_prompt;
        let plain = fallback_brief_without_the_request(prompt);
        assert!(full.starts_with(&plain), "{plain}");
        assert!(!plain.contains("วงดัง") && !plain.contains("listener asked"));
        assert!(plain.contains("synthwave") && plain.ends_with("No vocals."));
    }

    #[test]
    fn every_canned_line_is_short_has_no_digits_and_differs_from_the_others() {
        let mut seen = std::collections::HashSet::new();
        for moment in Moment::ALL {
            for variant in 0..3 {
                let line = canned_line(moment, variant);
                assert!(crate::boss::fits(line, &crate::boss::LINE_CHARS), "{line}");
                assert!(!line.chars().any(|c| c.is_ascii_digit()), "{line}");
                assert!(seen.insert(line), "{line}");
            }
        }
    }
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
