# Boss Rush: one boss, three forms, one per round

Branch `juice`. All of it is in the raid and on screen: the engine, the beatmap, its hash,
the grading and the server's replay are untouched (`git diff main -- crates/engine` is
empty). The same run scores the same, with the same input log, in every form; only the
boss's hit points and looks change.

## How it works

* **Forms.** When a level is made, the language model writes the boss's three forms in the
  same request, as one story: the first form, the angry form (`angry_form`), the last form
  (`final_form`). Each has a name, a personality and four lines, under the same length and
  content checks as before. A later form that fails the checks is replaced by a built-in
  one; a level stored before Boss Rush, or a boss from the built-in templates (no model, or
  the model failed), gets the built-in later forms: "<name> ร่างคลั่ง", "<name> ร่างสุดท้าย".
* **Voices.** The level can be played as soon as the first form's four voices are made, as
  before. The later forms' eight lines are voiced afterwards, in the background, through
  the same ElevenLabs gate at its lowest priority (behind songs and first forms, never
  dropped). They are saved with the song as `boss2-<line>.mp3` and `boss3-<line>.mp3`.
* **Which form.** The form is the level's round on chain: round 0 is the first form, 1 the
  angry form, 2 the last, 3 the first again, and so on. `BOSS_TIERS` (1–3, default 3)
  sets the length of the rush: 2 is first and last, 1 is the old single boss.
* **Hit points.** First form: as before (solo hit points × `RAID_PARTY_SIZE`). Angry form
  ×1.5, last form ×2.
* **Difficulty.** Left out: it is part of the beatmap hash, so a form cannot change it.
* **Closing a round.** As before, only the level's NFT owner can close it, at least a minute
  after its first play. On a level the server minted (from the host screen), the host
  screen has "ปิดรอบ + บอสใหม่": the server sends `closeRound` with its own key and pays
  the gas. Other levels are closed from the level page with the owner's wallet. Closing
  moves the rush on even if the boss is still standing, because the form is the round.

## On screen

* Host screen and phone: `BOSS n/N` beside the boss; the form's name, lines and picture.
* A later form is the first form's creature grown: a thicker body, other colours, red eyes,
  horns, and a crown on the last form, drawn a little larger. The first form is drawn
  exactly as before.
* As soon as a new form comes in, the host screen shows (and, with sound on, plays) its
  opening line.
* When the last form falls: "ALL BOSSES DEFEATED" on the host screen for ten seconds, with
  the top five damage over all three forms of the rush.

## Pictures (`just e2e-boss`)

* `host-round-0-form-1-1920x1080.png`, `host-round-1-form-2-…`, `host-round-2-form-3-…`,
  `host-round-3-form-1-…`: the host screen as each form comes in, saying its opening line.
* `host-all-defeated-1920x1080.png`: the banner after the last form.
* `phone-form-1-390x844.png`, `phone-form-3-390x844.png`: the same bot on a phone, in the
  first and the last form.
* `rush.json`: hit points, form names, plays per form and the rush's top damage of the run.
