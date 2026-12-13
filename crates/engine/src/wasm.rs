//! Browser bindings. Beatmaps and summaries cross the boundary as JSON strings.

use crate::beatmap::{Beatmap, Difficulty};
use crate::judge::Judge;
use wasm_bindgen::prelude::*;

fn parse_beatmap(json: &str) -> Result<Beatmap, JsError> {
    let beatmap: Beatmap = serde_json::from_str(json)?;
    beatmap.validate()?;
    Ok(beatmap)
}

#[wasm_bindgen(js_name = engineVersion)]
pub fn engine_version() -> String {
    crate::ENGINE_VERSION.to_string()
}

/// `pcm` is mono samples in -1..1; `difficulty` is 0 easy, 1 normal, 2 hard. Returns beatmap JSON.
/// `asked_bpm` is the tempo the song was asked for, when it was made from a prompt: a
/// detected tempo that is twice, half, 3/2 or 2/3 of it is put right.
#[wasm_bindgen(js_name = generateBeatmap)]
pub fn generate_beatmap(
    pcm: &[f32],
    sample_rate: u32,
    difficulty: u8,
    asked_bpm: Option<f64>,
) -> Result<String, JsError> {
    let difficulty = Difficulty::from_u8(difficulty)
        .ok_or_else(|| JsError::new("difficulty must be 0, 1 or 2"))?;
    Ok(serde_json::to_string(&crate::generate_asked(
        pcm,
        sample_rate,
        difficulty,
        false,
        asked_bpm,
    )?)?)
}

/// Like `generateBeatmap`, for a boss level: the loudest stretch of the song becomes the
/// rage phase (`rage: {startMs, endMs}` in the JSON) and is charted more densely.
#[wasm_bindgen(js_name = generateBossBeatmap)]
pub fn generate_boss_beatmap(
    pcm: &[f32],
    sample_rate: u32,
    difficulty: u8,
    asked_bpm: Option<f64>,
) -> Result<String, JsError> {
    let difficulty = Difficulty::from_u8(difficulty)
        .ok_or_else(|| JsError::new("difficulty must be 0, 1 or 2"))?;
    Ok(serde_json::to_string(&crate::generate_asked(
        pcm,
        sample_rate,
        difficulty,
        true,
        asked_bpm,
    )?)?)
}

/// Hit points of the beatmap's boss for one player.
#[wasm_bindgen(js_name = bossHp)]
pub fn boss_hp(beatmap_json: &str) -> Result<u32, JsError> {
    Ok(crate::boss::solo_hp(&parse_beatmap(beatmap_json)?))
}

/// Hit points a hit of this grade (0 perfect, 1 great, 2 good) takes off the boss.
#[wasm_bindgen(js_name = hitDamage)]
pub fn hit_damage(grade: u8) -> u32 {
    crate::boss::hit_damage(match grade {
        0 => crate::judge::Grade::Perfect,
        1 => crate::judge::Grade::Great,
        2 => crate::judge::Grade::Good,
        _ => crate::judge::Grade::Miss,
    })
}

/// The beatmap tied to its song: `audio` is the file exactly as it will be uploaded. Its
/// keccak256 goes into the JSON as `audioHash`, and so into the beatmap's hash.
#[wasm_bindgen(js_name = withAudio)]
pub fn with_audio(beatmap_json: &str, audio: &[u8]) -> Result<String, JsError> {
    let mut beatmap = parse_beatmap(beatmap_json)?;
    beatmap.audio_hash = Some(crate::beatmap::AudioHash::of(audio));
    Ok(serde_json::to_string(&beatmap)?)
}

/// keccak256 of the beatmap as a 0x-prefixed hex string.
#[wasm_bindgen(js_name = beatmapHash)]
pub fn beatmap_hash(beatmap_json: &str) -> Result<String, JsError> {
    Ok(parse_beatmap(beatmap_json)?.hash_hex())
}

#[wasm_bindgen]
#[derive(Clone, Copy)]
pub struct HitResult {
    pub note: u32,
    /// 0 perfect, 1 great, 2 good. A press that hits nothing returns no result.
    pub grade: u8,
    #[wasm_bindgen(js_name = deltaMs)]
    pub delta_ms: i32,
}

#[wasm_bindgen]
pub struct LiveJudge {
    inner: Judge,
    /// Misses found while handling a press, handed out by the next `advance`.
    pending_missed: Vec<u32>,
}

#[wasm_bindgen]
impl LiveJudge {
    #[wasm_bindgen(constructor)]
    pub fn new(beatmap_json: &str) -> Result<LiveJudge, JsError> {
        Ok(LiveJudge {
            inner: Judge::new(&parse_beatmap(beatmap_json)?),
            pending_missed: Vec::new(),
        })
    }

    /// Call every frame with the current song time. Returns indices of notes that were just missed.
    pub fn advance(&mut self, now_ms: f64) -> Vec<u32> {
        let mut missed = std::mem::take(&mut self.pending_missed);
        missed.extend(self.inner.advance(now_ms as i64));
        missed
    }

    pub fn press(&mut self, t_ms: i32, lane: u8) -> Option<HitResult> {
        let (missed, hit) = self.inner.press(i64::from(t_ms), lane);
        self.pending_missed.extend(missed);
        hit.map(|h| HitResult {
            note: h.note,
            grade: h.grade as u8,
            delta_ms: h.delta_ms,
        })
    }

    /// Call when the song ends. Returns the remaining missed notes.
    pub fn finish(&mut self) -> Vec<u32> {
        let mut missed = std::mem::take(&mut self.pending_missed);
        missed.extend(self.inner.finish());
        missed
    }

    #[wasm_bindgen(getter)]
    pub fn combo(&self) -> u32 {
        self.inner.combo()
    }

    #[wasm_bindgen(getter)]
    pub fn score(&self) -> u32 {
        self.inner.score()
    }

    /// Presses so far that hit nothing.
    #[wasm_bindgen(getter)]
    pub fn strays(&self) -> u32 {
        self.inner.strays()
    }

    /// Points one stray press costs.
    #[wasm_bindgen(getter, js_name = strayPenalty)]
    pub fn stray_penalty(&self) -> u32 {
        crate::judge::Rules::DEFAULT.stray_penalty
    }

    /// Summary as JSON: score, maxCombo, accuracyBp, perfect, great, good, miss, stray, rank.
    pub fn summary(&self) -> Result<String, JsError> {
        Ok(serde_json::to_string(&self.inner.summary())?)
    }
}
