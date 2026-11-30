//! BeatMint engine: beatmap generation and judgement, shared by the browser (WASM) and the server.

/// Version of the engine, recorded in beatmaps so the server can reject mismatched builds.
pub const ENGINE_VERSION: &str = env!("CARGO_PKG_VERSION");

#[cfg(feature = "wasm")]
mod wasm {
    use wasm_bindgen::prelude::*;

    #[wasm_bindgen(js_name = engineVersion)]
    pub fn engine_version() -> String {
        super::ENGINE_VERSION.to_string()
    }
}
