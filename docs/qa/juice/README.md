# Juice: what a hit and a miss look and sound like

Branch `juice`. Everything here is display only: the judge, the score, the input log, the
server's replay and the beatmap hash are untouched (`git diff main -- crates/engine` is
empty).

## What there is

| Moment | Sound | Picture |
| --- | --- | --- |
| Hit | `hit-perfect` / `hit-great` / `hit-good`, started before anything is drawn | Sparks from the receptor in the lane's colour, more and bigger the better the grade |
| Hit on the boss | `boss-hurt`, at most every 300 ms | The boss flinches and blinks red; `-100` / `-70` / `-40` rises from the lane and fades |
| Miss | `miss` (one for any notes missed in the same frame) | The screen jolts lightly for 140 ms, then the boss lunges and the screen flashes red |
| Every 10 in a row | `combo` | The combo number jumps (on the stage and in the wide screen's side panel) |
| Rage warning | `boss-rage` | (as before) |
| The boss's last hit point | `boss-defeated` | The boss bursts into its own pixels; its box lets them show through |
| Countdown | tick, go (made by the game) | (as before) |

* Sounds are AudioBuffers made before the run: the files of `just make-sfx` in
  `web/public/sfx/` when there are any, or else the game's own (`web/src/game/sfxSynth.ts`).
  No `<audio>` element. All effects together are at 0.6 of a sound peaking at -3 dBFS, well
  under the song.
* The 🔊 button in the play bar mutes and unmutes them mid-run, without restarting it; the
  choice is remembered (localStorage, which may fail without breaking anything). On by default.
* Sparks (96) and the boss's pixels (256) live in pools made when the stage is built, and
  the damage numbers are 4 ready-made texts per value. When a pool is full the oldest
  particle is reused, so the number on screen never passes the pool's size. Everything is
  drawn once, unseen, in the lead-in, so the first hit uploads nothing.
* With `prefers-reduced-motion`: no jolt, no flinch, no lunge, no burst, numbers that do not
  rise, and a third as many sparks that barely move. The red blink and the sounds stay.

## Pictures (390x844, `just e2e-boss` or `just e2e juice.mjs`)

* `sparks-390x844.png`: sparks and damage numbers after a run of hits.
* `boss-hurt-390x844.png`: the boss in the red of a hit, 40 ms in, mid-flinch.
* `boss-explode-390x844.png`, `boss-explode-late-390x844.png`: the boss bursting.
* `juice-390x844.mp4`: the last 12 seconds of a run, through the burst.
* `latency.json`: key event to sound start, from real key presses.
* `compare.json`: this build against main (frame rate with the CPU 4x slower, the result of
  the same run, key waits).

## Measured (13 Dec 2026, headless Chromium 159 on WSL, software rendering)

The same result. A bot plays the demo with the same presses on main and on this branch
(`web/e2e/juice-compare.mjs`), and on this branch with the effects on and off
(`web/e2e/juice.mjs`). Score 125,938, rank A, ACC 90.30 %, max combo 11, boss damage 12,010
and all 126 presses of the input log are identical. Presses are handed over 400 ms ahead with
their own song time, so the result depends on the input alone, not on how fast the browser
draws.

Key to sound (real key presses, 49 hits; `latency.json` from the last `just e2e-boss`, the
two rows of the wait before the handler from `compare.json`):

| | p50 | p95 | max |
| --- | --- | --- | --- |
| Key handler has the event → sound started (this branch) | 0.2 ms | 0.4 ms | 0.9 ms |
| Same, CPU 4x slower (37 hits) | 0.9 ms | 2.1 ms | 3.7 ms |
| Event's time stamp → sound started (this branch) | 24 ms | 60 ms | 63 ms |
| Event's time stamp → key handler, main | 24 ms | 72 ms | 82 ms |
| Event's time stamp → key handler, this branch | 17 ms | 50 ms | 64 ms |

The wait before the handler is the browser's: the event sits until the main thread has drawn
the frame, and here a frame is drawn in software. It is there on main as well. How long it
is on a phone was not measured here.

Frame rate at 390x844 @2x with the CPU 4x slower (whole song, the bot playing):

| Build | fps | frame p50 | game code per frame p50 / p95 |
| --- | --- | --- | --- |
| main, run 1 / 2 | 7.3 / 5.0 | 117 / 183 ms | 1.7 / 5.7 ms, 2.4 / 14.6 ms |
| this branch, run 1 / 2 | 7.0 / 4.8 | 133 / 200 ms | 2.1 / 7.9 ms, 3.5 / 12.1 ms |
| this branch, effects off | 6.0 | 167 ms | 2.4 / 6.6 ms |

Means 6.2 (main) and 5.9 fps (this branch): a difference smaller than the spread between two
runs of main. Software rendering at 4x makes every frame slow here, so these numbers say
only that no drop shows above that noise; the game's own code costs about 0.5 to 1 ms more
per frame at 4x (some 0.2 ms on a normal CPU). A real phone is the test that counts.

## Repeat

    BOSS_MODE=1 MOCK_AI=1 DEV_SERVER_PORT=8797 DEV_WEB_PORT=5183 just e2e juice.mjs

The comparison needs main in a worktree served by its own vite on :5193 (proxying to the
stack's server on :8797), then:

    BOSS_MODE=1 just _with-stack "E2E_BASELINE_URL=http://localhost:5193 node e2e/juice-compare.mjs"
