//! A smaller copy of a level's song for phones to download: Opus in WebM, made with ffmpeg.
//!
//! The original upload is always kept and is what the level was made from. The copy only
//! saves download time; a browser that cannot decode it asks for the original instead.

use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tokio::process::Command;

/// Containers an upload may be. Anything else (playlists, scripts that name other files)
/// is refused by ffmpeg itself, so an upload can never make it open another file or address.
const INPUT_FORMATS: &str = "wav,mp3,ogg,flac,mov,matroska,aac";
const TIME_LIMIT: Duration = Duration::from_secs(60);

/// Writes an Opus copy of `input` to `output`. Returns Ok(false) when ffmpeg is not
/// installed, or the copy is not smaller than the original (nothing is left behind then).
pub async fn to_opus(ffmpeg: &str, input: &Path, output: &Path, kbps: u32) -> Result<bool, String> {
    let partial = output.with_extension("part");
    let run = Command::new(ffmpeg)
        .args(["-nostdin", "-v", "error", "-y"])
        .args(["-format_whitelist", INPUT_FORMATS])
        .args(["-protocol_whitelist", "file"])
        .arg("-i")
        .arg(input)
        .args(["-vn", "-sn", "-dn", "-map_metadata", "-1"])
        .args(["-c:a", "libopus", "-b:a", &format!("{kbps}k"), "-f", "webm"])
        .arg(&partial)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .output();
    let finished = match tokio::time::timeout(TIME_LIMIT, run).await {
        Err(_) => Err("ffmpeg took too long".to_string()),
        Ok(Err(e)) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Ok(Err(e)) => Err(format!("could not run ffmpeg: {e}")),
        Ok(Ok(done)) if !done.status.success() => Err(String::from_utf8_lossy(&done.stderr)
            .lines()
            .last()
            .unwrap_or("ffmpeg failed")
            .to_string()),
        Ok(Ok(_)) => Ok(()),
    };
    let sizes = async {
        let made = tokio::fs::metadata(&partial).await.ok()?.len();
        let original = tokio::fs::metadata(input).await.ok()?.len();
        Some((made, original))
    };
    let keep = match (&finished, sizes.await) {
        (Ok(()), Some((made, original))) => made > 0 && made < original,
        _ => false,
    };
    if keep {
        tokio::fs::rename(&partial, output)
            .await
            .map_err(|e| e.to_string())?;
    } else {
        let _ = tokio::fs::remove_file(&partial).await;
    }
    finished.map(|()| keep)
}
