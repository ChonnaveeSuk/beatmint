# Juice 2: more on every press

Branch `juice`. Display only, as the first round: the engine, the beatmap and its hash, the
judging, the score, the input log and the server's replay are untouched
(`git diff main -- crates/engine web/src/engine.ts` is empty), and the result of the same
run is the same on main and here, with either setting (`compare.json`, `sameAsMain`). No
hit-stop: nothing ever stops or slows the picture; every effect is drawn from the song's own
time.

## What there is

| # | When | What | With "ลูกเล่น: น้อย" |
| --- | --- | --- | --- |
| 1 | A hit | The receptor squashes and springs back (240 ms); a ring flies out of it in the grade's colour (320 ms); the lane flashes its whole height (100 ms); the grade word pops in its colour, PERFECT the biggest and with a hop | A shallow squash, a small faint ring, a faint flash, a small pop |
| 2 | A finger's hit (touch only) | `navigator.vibrate(12)`, after the sound. Skipped without a word where the browser cannot vibrate, before the page has had a tap, or with the switch off ("สั่นเบาๆ ตอนกดโดน" in the settings, on by default) | (its own switch, not this one) |
| 3 | 20 in a row | The field's own lines light up: its outer edges to full, the lines between the lanes from 12 % to up to 82 %, in cyan, brighter on the beat | Off |
| 3 | 50 in a row | FEVER! above the grade word, and the background changes colour on every beat (the lanes' four colours), until the next miss | Off |
| 4 | Every beat | The lanes' colours swell lightly and the screen's two edges light up, the first beat of a bar the most. From the beatmap's tempo grid (`bpmX100`, `offsetMs`), read only | Off |
| 5 | A miss | The screen's edges flash red (260 ms) and the missed note's lane darkens (150 ms) | Off |
| 6 | Always | Minty, a mint-green pixel sprout with headphones (16 x 16, drawn for BeatMint), beside the lanes on a wide screen, under the receptors on a phone; never over a note or a receptor. Sways on the beat, jumps on a PERFECT, flinches on a miss, dances in a fever, throws its arms up when the boss falls | Hidden |
| 7 | The play bar | "ลูกเล่น: เต็ม / น้อย": switches mid-run, keeps no focus, remembered (localStorage in try/catch). Starts at เต็ม, or at น้อย when the device asks for reduced motion, until the player picks | |

* Every effect is a fixed set of objects made with the stage: rings, bursts and Minty's poses
  are slots and textures made once; a hit or a miss writes numbers into typed arrays. The
  notes, bursts and rings are drawn into the Graphics the stage already redrew every frame.
* What is drawn costs pixels, even when clear: the lane flash and the beat brighten the
  lanes' own colours (drawn anyway), the combo lights the field's own lines, the fever's
  colour is the renderer's clear colour, and anything clear is left out of the frame.

## Measured

`compare.json`, from `node e2e/juice2-compare.mjs` (below): headless Chromium, 390x844 @2x
with touch, the CPU slowed 4x, the demo song played whole by a bot that reaches 50 in a row
twice and misses twice. "Before" is de56e0e (the branch just before this round).

| | Before | After, เต็ม | After, น้อย |
| --- | --- | --- | --- |
| Frames per second, whole song (3 runs each, alternating) | 11.3 | 9.5 (-16 %) | 10.6 (-6 %) |
| Game code per frame, p50 / p95 | 1.1 / 2.4 ms | 1.4 / 3.4 ms | 1.2 / 2.5 ms |
| GPU process per frame, 10-14 s into the song (trace) | 66 ms | 84 ms | 76 ms |
| Main thread per frame besides waiting for it (trace) | 18 ms | 20 ms | 19 ms |

* The frame rate there is set by drawing, not by the code: headless Chromium draws WebGL in
  software (SwiftShader) in its GPU process, with the game's 4x MSAA, and the page waits for
  it on every frame (`GLES2::ReadPixels`, about 90 % of the main thread). Every pixel filled
  costs, clear or not; the CPU slowdown does not reach the GPU process. A phone's GPU fills
  these pixels in a fraction of the time; what the 4x slowdown stands for, the code per
  frame, moved by 0.1 to 0.3 ms.
* The first version of this round halved the frame rate there (6.8 against 14.1 fps): large
  sprites in add blend over the lanes, the field and the screen. The five commits marked
  "cheaper" took them out without changing the look (see the git log); with them, the light
  set is within the runs' spread of before, and full effects cost about a sixth. No single
  effect stands out any more: hiding any one of the beat's edges, Minty or the words moves the
  GPU time by less than the runs' spread (about 10 ms on this machine).

Time inside the game's handler from a real input to the start of its sound (`sfxLatency`):

| Input | Before p50 / p95 / max | After (เต็ม) p50 / p95 / max |
| --- | --- | --- |
| Keys, 1280x720 | 0.2 / 0.3 / 0.8 ms | 0.2 / 0.3 / 0.8 ms |
| Keys, CPU 4x | 0.7 / 1.3 / 4.5 ms | 0.8 / 2.0 / 3.0 ms |
| Taps, 390x844 | 0.2 / 0.2 / 0.5 ms | 0.2 / 0.7 / 0.7 ms |
| Taps, CPU 4x | 0.6 / 1.5 / 2.1 ms | 0.2 / 1.3 / 5.1 ms |

p95 stays under 5 ms everywhere. The buzz (item 2) runs after the sound has started.

The taps hit fewer notes after (14 to 30 of 49, against 44 to 48 before): the taps come
through the DevTools protocol, and each one's own `event.timeStamp` already arrives 40 to
180 ms after it was sent, later as the frames grow longer, so later taps miss. The game
judges by that timestamp, which a phone takes from the touch itself; the result test
(presses handed over 400 ms early) gives the same score, accuracy, max combo, rank, boss
damage and input log on main, after with เต็ม and after with น้อย.

## Pictures

From `just record-juice2` (a local chain, MOCK_AI, boss mode; calls no service).

| Desktop 1280x720 | Phone 390x844 @2x |
| --- | --- |
| | `phone-hit-minty-jumps.png`: a PERFECT: squashed receptor, ring, lane flash, the word popped, Minty in the air |
| `desktop-combo-glow.png`: 30 in a row, the lines lit, Minty beside the field | `phone-combo-glow.png` |
| `desktop-fever.png`: FEVER!, the background in the beat's colour | `phone-fever.png` |
| `desktop-miss.png`: red edges, the dark lane, Minty flinching | `phone-miss.png` |
| `desktop-boss-down-minty-cheers.png`: the boss bursts, Minty's arms up | `phone-boss-down-minty-cheers.png` |
| `desktop-lite.png`: after "ลูกเล่น: น้อย" | `phone-lite.png` |

The 15 s clip with the game's own sound is `target/demo-video/juice2.mp4` (not committed):
8 s around the fever and a miss, 3 s around the boss's fall, 4 s from the press of
"ลูกเล่น" on, with the light set.

## Checks

* `e2e/juice2.mjs` (in `just e2e-boss`): Minty clear of the lanes, the receptors, the side
  panels, the boss and the play bar at 390x844, 360x640, 844x390, 1280x720 and 1920x1080, at
  the top of its jump; the glow exactly from 20 in a row and FEVER! exactly from 50 until
  the miss, frame by frame; the beat at 124 BPM from the beatmap; the red edges; Minty's
  poses; the button (mid-run, the input log untouched, no focus, remembered, reduced motion
  starts at น้อย, น้อย shows none of 3 to 6); one buzz of 15 ms at most per hit tap, none
  with the switch off, nothing and no error without `navigator.vibrate`.
* `e2e/juice.mjs`: the same result with the effects on and off (reduced motion is now the
  light set).

## Repeating the comparison

The before and main builds run from worktrees beside the stack of `just _with-stack`
(anvil :8545, the server :8797, this build :5183):

```sh
git worktree add --detach target/tmp/wt-base de56e0e
git worktree add --detach target/tmp/wt-main main
for wt in wt-base wt-main; do
  cp -r web/src/engine-wasm target/tmp/$wt/web/src/
  ln -s "$PWD/web/node_modules" target/tmp/$wt/web/node_modules
  ln -s "$PWD/node_modules" target/tmp/$wt/node_modules
  printf "import { mergeConfig } from 'vite'\nimport base from './vite.config'\nexport default mergeConfig(base, { cacheDir: '../../wt-cache-%s', server: { fs: { allow: ['%s'] } } })\n" $wt "$PWD" > target/tmp/$wt/web/vite.wt.config.ts
done
BOSS_MODE=1 BOSS_TIERS=3 RAID_PARTY_SIZE=4 just _with-stack "sleep 86400" &   # wait for :5183
(cd target/tmp/wt-base/web && PORT=8797 node_modules/.bin/vite --config vite.wt.config.ts --port 5194 --strictPort &)
(cd target/tmp/wt-main/web && PORT=8797 node_modules/.bin/vite --config vite.wt.config.ts --port 5193 --strictPort &)
cd web && E2E_BASELINE_URL=http://localhost:5194 E2E_MAIN_URL=http://localhost:5193 E2E_WEB_URL=http://localhost:5183 node e2e/juice2-compare.mjs
```
