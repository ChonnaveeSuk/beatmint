//! BeatMint engine: beatmap generation and judgement, shared by the browser (WASM) and the server.

pub mod beatmap;
pub mod boss;
pub mod generate;
pub mod judge;
pub mod onset;
pub mod tempo;

#[cfg(feature = "wasm")]
mod wasm;

pub use beatmap::{AudioHash, Beatmap, Difficulty, Note, Section};
pub use generate::{GenerateError, generate, generate_asked, generate_boss};
pub use judge::{Grade, Hit, InputEvent, Judge, Replay, Rules, Summary, judge_log, replay_log};

pub const ENGINE_VERSION: &str = env!("CARGO_PKG_VERSION");
