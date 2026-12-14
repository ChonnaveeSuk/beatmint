//! Levels and issued scores on the filesystem, under `DATA_DIR`.

use crate::ai::SongPlan;
use crate::boss::{Boss, Line, voice_file};
use beatmint_engine::Beatmap;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LevelMeta {
    pub title: String,
    /// MIME type of the stored audio; None until the audio is uploaded.
    pub audio_type: Option<String>,
    /// The prompt the song was made from, when the creator's browser sent one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    /// The level's boss; only levels made with boss mode on have one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub boss: Option<Boss>,
    /// The song the boss was made with. The voices of its later forms are recorded after
    /// the level is stored, so they are found there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub boss_song: Option<String>,
}

/// The one score the server agreed to sign for a paid play.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ScoreRecord {
    /// keccak256 of the input log that earned it.
    pub log_hash: String,
    pub score: u64,
}

pub struct Store {
    root: PathBuf,
    /// Level uploads go one at a time, so "is it stored yet?" and the write that follows are
    /// one step: two uploads at the same moment cannot both be the first.
    level_writes: tokio::sync::Mutex<()>,
}

/// What became of a level's song upload.
#[derive(Debug, PartialEq, Eq)]
pub enum AudioSaved {
    Saved,
    /// The level already had this very file.
    Again,
    /// The level already has a different file, which stays.
    Taken,
    UnknownLevel,
}

/// `0x` followed by 64 lowercase hex digits; anything else never touches the filesystem.
pub fn is_hash(text: &str) -> bool {
    text.len() == 66
        && text.starts_with("0x")
        && text[2..]
            .bytes()
            .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

impl Store {
    pub fn new(root: impl Into<PathBuf>) -> Store {
        Store {
            root: root.into(),
            level_writes: tokio::sync::Mutex::new(()),
        }
    }

    fn level(&self, hash: &str) -> PathBuf {
        debug_assert!(is_hash(hash));
        self.root.join("levels").join(hash)
    }

    async fn read_json<T: for<'de> Deserialize<'de>>(path: PathBuf) -> std::io::Result<Option<T>> {
        match tokio::fs::read(&path).await {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map(Some)
                .map_err(std::io::Error::other),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// Writes through a temporary file so a crash never leaves half a file behind.
    async fn write(path: PathBuf, bytes: &[u8]) -> std::io::Result<()> {
        if let Some(parent) = path.parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        let temporary = path.with_extension("tmp");
        tokio::fs::write(&temporary, bytes).await?;
        tokio::fs::rename(&temporary, &path).await
    }

    pub async fn beatmap(&self, hash: &str) -> std::io::Result<Option<Beatmap>> {
        Self::read_json(self.level(hash).join("beatmap.json")).await
    }

    pub async fn meta(&self, hash: &str) -> std::io::Result<Option<LevelMeta>> {
        Self::read_json(self.level(hash).join("meta.json")).await
    }

    /// The first upload of a level wins; later ones leave it untouched. True when this call
    /// stored it.
    pub async fn save_level(
        &self,
        hash: &str,
        title: &str,
        prompt: Option<&str>,
        beatmap: &Beatmap,
        boss: Option<(&Boss, Option<&str>)>,
    ) -> std::io::Result<bool> {
        let _one_at_a_time = self.level_writes.lock().await;
        if self.meta(hash).await?.is_some() {
            return Ok(false);
        }
        // The boss's voice was recorded with the song; the level keeps its own copy. A line
        // whose recording cannot be copied is simply not voiced in this level (until the
        // song has it: see `Store::level_boss_voice`).
        let boss_song = boss.and_then(|(_, song)| song).map(str::to_string);
        let boss = match boss {
            Some((boss, song)) => {
                let mut boss = boss.clone();
                for form in 1..=crate::boss::FORMS {
                    let Some(each) = boss.form_mut(form) else {
                        continue;
                    };
                    let mut voiced = Vec::new();
                    for line in std::mem::take(&mut each.voiced) {
                        let Some(song) = song else { break };
                        let file = crate::boss::voice_file(form, line);
                        let from = self.song(song).join(&file);
                        let to = self.level(hash).join(&file);
                        tokio::fs::create_dir_all(self.level(hash)).await?;
                        if tokio::fs::copy(from, to).await.is_ok() {
                            voiced.push(line);
                        }
                    }
                    each.voiced = voiced;
                }
                Some(boss)
            }
            None => None,
        };
        let dir = self.level(hash);
        Self::write(
            dir.join("beatmap.json"),
            &serde_json::to_vec(beatmap).map_err(std::io::Error::other)?,
        )
        .await?;
        let meta = LevelMeta {
            title: title.to_string(),
            audio_type: None,
            prompt: prompt.map(str::to_string),
            boss,
            boss_song,
        };
        Self::write(
            dir.join("meta.json"),
            &serde_json::to_vec(&meta).map_err(std::io::Error::other)?,
        )
        .await?;
        Ok(true)
    }

    /// Audio, too, is only stored once: a level's song never changes after the first upload.
    pub async fn save_audio(
        &self,
        hash: &str,
        content_type: &str,
        bytes: &[u8],
    ) -> std::io::Result<AudioSaved> {
        let _one_at_a_time = self.level_writes.lock().await;
        let Some(mut meta) = self.meta(hash).await? else {
            return Ok(AudioSaved::UnknownLevel);
        };
        if meta.audio_type.is_some() {
            let stored = tokio::fs::read(self.level(hash).join("audio.bin")).await?;
            return Ok(if stored == bytes {
                AudioSaved::Again
            } else {
                AudioSaved::Taken
            });
        }
        let dir = self.level(hash);
        Self::write(dir.join("audio.bin"), bytes).await?;
        meta.audio_type = Some(content_type.to_string());
        Self::write(
            dir.join("meta.json"),
            &serde_json::to_vec(&meta).map_err(std::io::Error::other)?,
        )
        .await?;
        Ok(AudioSaved::Saved)
    }

    /// Bytes stored under `levels/`, every level's files together.
    pub async fn levels_bytes(&self) -> std::io::Result<u64> {
        let root = self.root.join("levels");
        tokio::task::spawn_blocking(move || {
            let levels = match std::fs::read_dir(&root) {
                Ok(levels) => levels,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(0),
                Err(e) => return Err(e),
            };
            let mut total = 0;
            for level in levels {
                let level = level?;
                if !level.file_type()?.is_dir() {
                    continue;
                }
                for file in std::fs::read_dir(level.path())? {
                    let metadata = file?.metadata()?;
                    if metadata.is_file() {
                        total += metadata.len();
                    }
                }
            }
            Ok(total)
        })
        .await
        .map_err(std::io::Error::other)?
    }

    /// Where the original upload and its smaller Opus copy live.
    pub fn audio_paths(&self, hash: &str) -> (PathBuf, PathBuf) {
        let dir = self.level(hash);
        (dir.join("audio.bin"), dir.join("audio.opus.webm"))
    }

    /// The Opus copy of a level's song, when one was made.
    pub async fn opus_audio(&self, hash: &str) -> std::io::Result<Option<Vec<u8>>> {
        match tokio::fs::read(self.audio_paths(hash).1).await {
            Ok(bytes) => Ok(Some(bytes)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }

    pub async fn audio(&self, hash: &str) -> std::io::Result<Option<(String, Vec<u8>)>> {
        let Some(LevelMeta {
            audio_type: Some(kind),
            ..
        }) = self.meta(hash).await?
        else {
            return Ok(None);
        };
        Ok(Some((
            kind,
            tokio::fs::read(self.level(hash).join("audio.bin")).await?,
        )))
    }

    fn score_path(&self, scope: &str, play_id: u64) -> PathBuf {
        self.root
            .join("scores")
            .join(scope)
            .join(format!("{play_id}.json"))
    }

    /// `scope` separates deployments (chain id + vault address).
    fn song(&self, id: &str) -> PathBuf {
        debug_assert!(crate::ai::is_song_id(id));
        self.root.join("songs").join(id)
    }

    /// The plan is written after the audio, so a plan on disk means the song is complete.
    /// The mock's songs are WAV; the music service's are MP3.
    pub async fn save_song(&self, plan: &SongPlan, audio: &[u8]) -> std::io::Result<()> {
        let folder = self.song(&plan.id);
        let name = if audio.starts_with(b"RIFF") {
            "audio.wav"
        } else {
            "audio.mp3"
        };
        Self::write(folder.join(name), audio).await?;
        let json = serde_json::to_vec(plan).map_err(std::io::Error::other)?;
        Self::write(folder.join("plan.json"), &json).await
    }

    pub async fn song_plan(&self, id: &str) -> std::io::Result<Option<SongPlan>> {
        Self::read_json(self.song(id).join("plan.json")).await
    }

    /// The song and its media type.
    pub async fn song_audio(&self, id: &str) -> std::io::Result<Option<(Vec<u8>, &'static str)>> {
        for (name, media_type) in [("audio.mp3", "audio/mpeg"), ("audio.wav", "audio/wav")] {
            match tokio::fs::read(self.song(id).join(name)).await {
                Ok(bytes) => return Ok(Some((bytes, media_type))),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(e),
            }
        }
        Ok(None)
    }

    /// The boss made with a song, if one was.
    pub async fn song_boss(&self, id: &str) -> std::io::Result<Option<Boss>> {
        Self::read_json(self.song(id).join("boss.json")).await
    }

    /// Written after its voices, so a boss on disk is complete.
    pub async fn save_song_boss(&self, id: &str, boss: &Boss) -> std::io::Result<()> {
        let json = serde_json::to_vec(boss).map_err(std::io::Error::other)?;
        Self::write(self.song(id).join("boss.json"), &json).await
    }

    /// `form` is 1 for the boss itself, 2 and 3 for its later forms.
    pub async fn save_song_boss_voice(
        &self,
        id: &str,
        form: usize,
        line: Line,
        audio: &[u8],
    ) -> std::io::Result<()> {
        Self::write(self.song(id).join(voice_file(form, line)), audio).await
    }

    pub async fn song_boss_voice(
        &self,
        id: &str,
        form: usize,
        line: Line,
    ) -> std::io::Result<Option<Vec<u8>>> {
        Self::read_bytes(self.song(id).join(voice_file(form, line))).await
    }

    /// The level's own copy, or the song's when the level has none: a later form's voice is
    /// often recorded after the level was stored.
    pub async fn level_boss_voice(
        &self,
        hash: &str,
        form: usize,
        line: Line,
    ) -> std::io::Result<Option<Vec<u8>>> {
        if let Some(bytes) = Self::read_bytes(self.level(hash).join(voice_file(form, line))).await?
        {
            return Ok(Some(bytes));
        }
        match self.meta(hash).await?.and_then(|meta| meta.boss_song) {
            Some(song) if crate::ai::is_song_id(&song) => {
                self.song_boss_voice(&song, form, line).await
            }
            _ => Ok(None),
        }
    }

    /// The level's boss with all its forms, and every line that has a voice by now. A level
    /// made before Boss Rush gets the built-in later forms; one made before boss mode, the
    /// built-in boss for its music. None for a level this server does not hold.
    pub async fn level_boss(&self, hash: &str) -> std::io::Result<Option<Boss>> {
        let Some(meta) = self.meta(hash).await? else {
            return Ok(None);
        };
        let mut boss = match meta.boss {
            Some(boss) => boss,
            None => crate::boss::fallback(meta.prompt.as_deref().unwrap_or_default(), &meta.title),
        }
        .with_forms();
        // The song's boss is written again when its later forms have their voices.
        let song = meta.boss_song.filter(|song| crate::ai::is_song_id(song));
        if let Some(newer) = match song {
            Some(song) => self.song_boss(&song).await.ok().flatten(),
            None => None,
        } {
            for (form, newer) in boss.forms.iter_mut().zip(newer.forms) {
                if form.name == newer.name {
                    for line in newer.voiced {
                        if !form.voiced.contains(&line) {
                            form.voiced.push(line);
                        }
                    }
                }
            }
        }
        Ok(Some(boss))
    }

    async fn read_bytes(path: PathBuf) -> std::io::Result<Option<Vec<u8>>> {
        match tokio::fs::read(path).await {
            Ok(bytes) => Ok(Some(bytes)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// `name` comes from `announcer::Slot::name`, never from a request as it stands.
    fn commentary(&self, name: &str, extension: &str) -> PathBuf {
        debug_assert!(crate::announcer::Slot::parse(name).is_some());
        self.root
            .join("commentary")
            .join(format!("{name}.{extension}"))
    }

    pub async fn commentary_text(&self, name: &str) -> std::io::Result<Option<String>> {
        Self::read_json(self.commentary(name, "json")).await
    }

    pub async fn save_commentary_text(&self, name: &str, text: &str) -> std::io::Result<()> {
        let json = serde_json::to_vec(text).map_err(std::io::Error::other)?;
        Self::write(self.commentary(name, "json"), &json).await
    }

    pub async fn commentary_audio(&self, name: &str) -> std::io::Result<Option<Vec<u8>>> {
        match tokio::fs::read(self.commentary(name, "mp3")).await {
            Ok(bytes) => Ok(Some(bytes)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e),
        }
    }

    pub async fn save_commentary_audio(&self, name: &str, audio: &[u8]) -> std::io::Result<()> {
        Self::write(self.commentary(name, "mp3"), audio).await
    }

    pub async fn score(&self, scope: &str, play_id: u64) -> std::io::Result<Option<ScoreRecord>> {
        Self::read_json(self.score_path(scope, play_id)).await
    }

    pub async fn save_score(
        &self,
        scope: &str,
        play_id: u64,
        record: &ScoreRecord,
    ) -> std::io::Result<()> {
        Self::write(
            self.score_path(scope, play_id),
            &serde_json::to_vec(record).map_err(std::io::Error::other)?,
        )
        .await
    }
}
