# syntax=docker/dockerfile:1
# BeatMint as one container: the server binary plus the built web app, on port 8787 (HTTP).
# Put HTTPS in front of it (Caddy, a load balancer or a Cloudflare Tunnel).
#
#   docker build -t beatmint .
#   docker run -d --name beatmint --env-file .env -e PUBLIC_BASE_URL=https://your.address \
#       -p 8787:8787 -v beatmint-data:/data beatmint
#
# Keys are read from the environment at run time; none are in the image (.env is in .dockerignore).

# ---- engine (WASM) and server (native)
FROM rust:1-bookworm AS rust
WORKDIR /src
RUN rustup target add wasm32-unknown-unknown \
    && cargo install wasm-pack --version 0.15.1 --locked
COPY Cargo.toml Cargo.lock ./
COPY crates crates
RUN cargo build --release --locked -p beatmint-server
RUN wasm-pack build crates/engine --target web --out-dir ../../web/src/engine-wasm --features wasm

# ---- web app
FROM node:24-bookworm-slim AS web
WORKDIR /src
RUN npm install -g pnpm@12.23.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY web/package.json web/
COPY contracts/package.json contracts/
RUN pnpm install --frozen-lockfile --filter web
COPY web web
COPY --from=rust /src/web/src/engine-wasm web/src/engine-wasm
RUN pnpm --filter web build

# ---- what runs
FROM debian:bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates ffmpeg \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --system --create-home --home-dir /app beatmint \
    && mkdir -p /data && chown beatmint /data
COPY --from=rust /src/target/release/beatmint-server /usr/local/bin/beatmint-server
COPY --from=web /src/web/dist /app/web
ENV PORT=8787 WEB_DIR=/app/web DATA_DIR=/data
USER beatmint
WORKDIR /app
# Levels, songs and score records live here; keep it on a volume.
VOLUME /data
EXPOSE 8787
CMD ["beatmint-server"]
