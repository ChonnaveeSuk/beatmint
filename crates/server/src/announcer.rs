//! The announcer: a spoken line for a finished run, or for a new leader on the host screen.
//!
//! Lines are written by Claude and voiced by ElevenLabs once per kind of moment, a few
//! variants each, and kept on disk. After that every request is answered from the store, so
//! the whole feature costs at most `Moment::ALL.len() * VARIANTS` lines and voices however
//! many people play. `beatmint-ai commentary` makes them all ahead of time.
//!
//! When Claude cannot be used, the built-in line for the slot is stored and voiced instead.
//! It stays until `beatmint-ai commentary --force` writes the lines again.

use crate::gate::Priority;
use crate::providers::{Moment, Providers};
use crate::store::Store;
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Different lines kept for each kind of moment, so the room does not hear one line all night.
pub const VARIANTS: u32 = 3;
/// How long a request for a line waits for Claude before using a built-in line instead.
pub const LINE_WAIT: Duration = Duration::from_secs(3);
/// How long a request for a voice waits for one that is still being made.
pub const VOICE_WAIT: Duration = Duration::from_secs(5);

/// One stored line: a kind of moment and which variant of it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Slot {
    pub moment: Moment,
    pub variant: u32,
}

impl Slot {
    /// The name used in URLs and file names, such as `great-1`.
    pub fn name(self) -> String {
        format!("{}-{}", self.moment.slug(), self.variant)
    }

    /// Only names this module made are accepted, so nothing else reaches the filesystem.
    pub fn parse(name: &str) -> Option<Slot> {
        let (slug, variant) = name.rsplit_once('-')?;
        let variant: u32 = variant.parse().ok()?;
        let slot = Slot {
            moment: Moment::from_slug(slug)?,
            variant,
        };
        (variant < VARIANTS && slot.name() == name).then_some(slot)
    }

    /// A variant picked by the clock: no need for more than that here.
    pub fn any(moment: Moment) -> Slot {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.subsec_nanos());
        Slot {
            moment,
            variant: (nanos / 1000) % VARIANTS,
        }
    }
}

/// Keeps two requests from paying for the same line or voice.
#[derive(Default)]
pub struct Announcer {
    writing: tokio::sync::Mutex<()>,
    voicing: Arc<Mutex<HashSet<Slot>>>,
}

impl Announcer {
    /// The line used for `slot` when Claude cannot write one.
    pub fn built_in(slot: Slot) -> &'static str {
        crate::ai::canned_line(slot.moment, slot.variant)
    }

    /// The stored line for `slot`, written now if there is none yet.
    pub async fn line(
        &self,
        store: &Store,
        providers: &Providers,
        slot: Slot,
    ) -> Result<String, String> {
        let name = slot.name();
        let stored = |e: std::io::Error| format!("commentary store: {e}");
        if let Some(text) = store.commentary_text(&name).await.map_err(stored)? {
            return Ok(text);
        }
        let _one_at_a_time = self.writing.lock().await;
        if let Some(text) = store.commentary_text(&name).await.map_err(stored)? {
            return Ok(text);
        }
        let mut earlier = Vec::new();
        for variant in (0..VARIANTS).filter(|v| *v != slot.variant) {
            let other = Slot { variant, ..slot }.name();
            if let Ok(Some(text)) = store.commentary_text(&other).await {
                earlier.push(text);
            }
        }
        // Without Claude the built-in line takes the slot, so it still gets a voice and the
        // next request does not wait for a model that is not answering.
        let text = match providers.commentary_line(slot.moment, &earlier).await {
            Ok(text) => text,
            Err(e) => {
                eprintln!("FALLBACK: built-in announcer line for {}: {e}", slot.name());
                Self::built_in(slot).to_string()
            }
        };
        store
            .save_commentary_text(&name, &text)
            .await
            .map_err(stored)?;
        Ok(text)
    }

    /// True if the caller should now make the voice for `slot`: it has none and nobody else
    /// is making it. Marked at once, so a request for the audio that arrives a moment later
    /// knows to wait. Follow with `voice`.
    pub async fn claim_voice(&self, store: &Store, slot: Slot) -> bool {
        let has_voice = store
            .commentary_audio(&slot.name())
            .await
            .is_ok_and(|audio| audio.is_some());
        !has_voice && self.voicing.lock().expect("not poisoned").insert(slot)
    }

    /// Makes and stores the voice for a claimed `slot`, and releases the claim.
    pub async fn voice(
        &self,
        store: &Store,
        providers: &Providers,
        slot: Slot,
        text: &str,
    ) -> Result<(), String> {
        let made = async {
            let audio = providers.speak(text, Priority::Commentary).await?;
            store
                .save_commentary_audio(&slot.name(), &audio)
                .await
                .map_err(|e| format!("commentary store: {e}"))
        }
        .await;
        self.voicing.lock().expect("not poisoned").remove(&slot);
        made
    }

    pub fn is_voicing(&self, slot: Slot) -> bool {
        self.voicing.lock().expect("not poisoned").contains(&slot)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slot_names_round_trip_and_nothing_else_parses() {
        for moment in Moment::ALL {
            for variant in 0..VARIANTS {
                let slot = Slot { moment, variant };
                assert_eq!(Slot::parse(&slot.name()), Some(slot));
            }
            assert!(Slot::any(moment).variant < VARIANTS);
        }
        for bad in [
            "great",
            "great-3",
            "great-01",
            "great--1",
            "../great-1",
            "nope-0",
            "",
            "great-1.mp3",
        ] {
            assert_eq!(Slot::parse(bad), None, "{bad}");
        }
    }
}
