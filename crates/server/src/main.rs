use axum::{Router, routing::get};

fn app() -> Router {
    Router::new().route("/api/health", get(health))
}

async fn health() -> String {
    format!("ok engine={}", beatmint_engine::ENGINE_VERSION)
}

#[tokio::main]
async fn main() -> std::io::Result<()> {
    let port = std::env::var("PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(8787u16);
    let listener = tokio::net::TcpListener::bind(("0.0.0.0", port)).await?;
    println!("beatmint-server listening on http://localhost:{port}");
    axum::serve(listener, app()).await
}
