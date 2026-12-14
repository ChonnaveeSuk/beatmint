# คู่มือวันงาน BeatMint

ใช้ branch `main` (รวม juice แล้วเมื่อ 14 ธ.ค.) ทุกคำสั่งรันในโฟลเดอร์ `~/projects/beatmint`

## 1. เช้าก่อนออกจากบ้าน

**1.1 ยอด tKUB**

```
just balances
```

- ต้องเห็น `chain 25925`, `relayer` 3 tKUB ขึ้นไป, `deployer` 1 tKUB ขึ้นไป (`score signer` เป็น 0 ได้) และไม่มีคำว่า `same wallet`
- wallet ที่ mint และปิดรอบคือ "เจ้าของด่านคือ 0x…" ใต้ช่อง prompt บนจอ host ต้องมี tKUB ด้วย
- ไม่พอ: https://faucet.kubchain.com (5 tKUB ต่อ 24 ชม.) relayer คือ `0x46994227122956135FBc5752070Ee91860319b11`

**1.2 AI และเครื่อง**

```
just ai-check
just doctor
```

- `ai-check`: key ทุกตัวขึ้น `set` ลำดับ LLM ตรงที่ตั้งใจ ขึ้น `at most 3 requests` (ไม่ได้เรียก AI จริง เครดิตดูบนเว็บ ElevenLabs)
- `doctor`: บรรทัด `HOST_PASSCODE set` และ `/host mints with …` ต้องขึ้นต้นด้วย `ok` บรรทัดสุดท้าย `all required tools are installed`

**1.3 สำรองโค้ดและคลิป**

```
git status
git bundle create target/beatmint-1215.bundle --all
git bundle verify target/beatmint-1215.bundle
just runbook
explorer.exe "$(wslpath -w target)"
```

`git status` บรรทัดแรกต้องเป็น `On branch main` คัดลอก `beatmint-1215.bundle`, `demo-video/beatmint-demo.mp4` และ `RUNBOOK_DEMO_DAY.pdf` ลง USB และ Google Drive ชาร์จโน้ตบุ๊กกับมือถือที่ทำ hotspot ให้เต็ม

## 2. ที่งาน

1. ต่อ Wi-Fi ของงาน ถ้าเปิดเว็บช้าหรือหลุด ใช้ hotspot มือถือแทน
2. เปิด server กับ tunnel (terminal นี้ห้ามปิด และห้ามให้โน้ตบุ๊กหลับ):
   ```
   just tunnel-named
   ```
   ถ้าขึ้น `port 8787 is in use` ให้ Ctrl+C ที่ terminal เก่าที่เปิด server ไว้ก่อน
   รอจนขึ้น QR และบรรทัด `minting blocked: no`
   ต้องมี `guest play is on · relayer 0x…` และ `boss rush: 3 forms`
3. เปิด terminal ที่สองแล้วรัน:
   ```
   just tunnel-timing
   ```
   ทุกบรรทัดต้องเป็น `200` รอบที่สองของ `/assets/` และเพลงควรเป็น `cache=HIT`
4. **ทดสอบลำโพง**: เปิด `https://beatmint.party` แล้วกด "▶ เล่นเลย" (ด่านตัวอย่าง ไม่ต้องมี wallet) ปรับเสียงให้ดังพอ กดโดนแล้วต้องเห็นวงแหวน เลนวาบ และ Minty (ตัวการ์ตูนสีมินต์) ข้างเลน
5. จอโปรเจกเตอร์เปิด `https://beatmint.party/#/host` ใส่รหัส host แล้วกด "เข้า"
   - ใส่ผิด 5 ครั้งใน 1 นาที จะถูกล็อก 60 วิ
6. กด **F11** ให้เต็มจอ
7. **เช็กความกว้างจอ**: F12 → Console พิมพ์ `innerWidth` กด Enter ต้องได้ **1600 ขึ้นไป** (ตัวหนังสือจึงเป็นขนาดโปรเจกเตอร์) ไม่ถึงให้กด **Ctrl + -** แล้วเช็กใหม่: จอ 1440 ใช้ 90%, จอ 1366/1280 ใช้ 80% เสร็จแล้วกด F12 ปิด
8. กดปุ่ม "🔇 เสียงบอสและประกาศอันดับ 1: ปิด" หนึ่งครั้ง ต้องเปลี่ยนเป็น "🔊 …: เปิด" (ทุกครั้งที่ reload ต้องกดใหม่)
9. เอามือถือตัวเองสแกน QR ก่อนหนึ่งเครื่อง

## 3. ระหว่างเดโม

1. ขอ prompt จากกรรมการ พิมพ์ลงช่อง แล้วกด **"สร้างด่าน + บอส"**
   - ถ้าเป็น prompt ที่ซ้อมไปแล้ว ให้เติมคำ เช่น "…ตอนตีสอง" เพราะ prompt เดิมจะได้เพลงเดิม
2. รอ 15–20 วิ แถบความคืบหน้าวิ่งจาก "AI กำลังคิดเพลงและบอส…" ไปจนถึง "กำลัง mint … เป็น NFT…"
3. บอสกับ QR ขึ้น บอกห้องว่า "สแกนเพื่อเล่น · ไม่ต้องมี wallet" บนมือถือกด **"PAY TO PLAY"**
4. ดูหลอด HP, "N คนร่วมตี" และ TOP DAMAGE
   - เล่นจบ คะแนนส่งเอง (มือถือขึ้น "ส่งคะแนนแล้ว")
5. กด **"ปิดรอบ + บอสใหม่"** (ใต้ leaderboard) ได้เมื่อมีคนจ่ายเล่นในรอบนี้แล้ว (pool มากกว่า 0) **และ** รอบเริ่มมาครบ 60 วิ บรรทัดใต้ปุ่มบอกว่าขาดข้อไหน ("ปิดรอบได้เมื่อมีคนจ่ายเล่น…" / "ปิดรอบได้หลัง 14:05:30") กดแล้วขึ้น "กำลังปิดรอบ…" → "ปิดรอบแล้ว รอบใหม่กำลังเริ่ม"
6. BOSS 2/3 มี HP ×1.5 ต่อด้วย BOSS 3/3 มี HP ×2 ปราบร่างสุดท้ายได้จะขึ้น ALL BOSSES DEFEATED พร้อม 5 อันดับดาเมจรวม ค้างจอ 10 วิ
7. **KubScan** (tab ใหม่) ธุรกรรมล่าสุดของห้อง: กดลิงก์ใต้ "ส่งคะแนนแล้ว" บนมือถือ หรือเปิด
   - สัญญาเกม: https://testnet.kubscan.com/address/0xAb9d7A17518f93Cddd5F9B29F1D81897FDaF04D7
   - relayer: https://testnet.kubscan.com/address/0x46994227122956135FBc5752070Ee91860319b11
8. ประโยคปิด: "ด่านเป็น NFT บน KUB Chain รายได้ 70% เข้าผู้สร้าง"

## 4. ถ้ามีปัญหา

| อาการ | ทำทันที |
|---|---|
| สร้างด่านเกิน 60 วิ | คุยกับห้องต่อ รอได้ถึง 90 วิ ถ้ายังไม่มา กด F5 (ไม่ต้องใส่รหัสใหม่) เลือกด่านที่ซ้อมไว้ใน "ด่านทั้งหมด" ใต้ช่อง prompt แล้วกดปุ่มเสียงบอสใหม่ |
| AI ล่ม (Claude/Gemini) | ไม่ต้องทำอะไร ถ้าเกิน 20 วิ server ใช้แผนในตัวเอง ด่านยังมา แต่บอสเป็นแบบในตัว |
| ElevenLabs เครดิตหมด / 429 | จอขึ้น "บริการแต่งเพลงใช้ไม่ได้ตอนนี้" ให้กดเพลงใต้ "เพลงสำรอง (ไม่ต้องใช้ AI)" ถ้า terminal ขึ้น 429 บ่อย ลด `ELEVENLABS_MAX_CONCURRENCY` แล้ว restart ตอนพักระหว่างรอบ |
| tunnel หลุด (1033/530, สแกน QR แล้วเปิดไม่ขึ้น) | รอ 30 วิ เพราะ cloudflared ต่อใหม่เอง ถ้าไม่กลับ กด Ctrl+C แล้วรัน `just tunnel-named` ใหม่ ที่อยู่และ QR ยังเหมือนเดิม |
| เน็ตล่ม | ต่อ hotspot ถ้าไม่มีเน็ตเลย เปิดคลิปสำรองด้วย `explorer.exe "$(wslpath -w target/demo-video)"` แล้วเลือก `beatmint-demo.mp4` (2:22) หรือ `beatmint-teaser.mp4` (0:30) หรือเปิดจาก USB |
| relayer tKUB หมด (ท้ายจอ host ขึ้น "ต่ำกว่า … เติมก่อนที่ guest จะเล่นไม่ได้", guest จ่ายไม่ได้) | ใช้ MetaMask โอน tKUB ไปที่ `0x46994227122956135FBc5752070Ee91860319b11` หรือขอ faucet |
| คนกดสร้างด่านถล่ม | ตั้ง `PUBLIC_CREATE=0` แล้ว restart (ดูข้อ 6) จอ host ยังสร้างด่านได้ |
| HP ไม่ลด | ดูมือถือผู้เล่น: ถ้าขึ้น "ส่งคะแนนไม่ได้" ให้กด "ลองใหม่" รอบที่เล่นแบบ AUTO ไม่นับ เช็กยอด relayer เช็กว่าท้ายจอ host ขึ้น "ติดต่อ chain ไม่ได้" หรือไม่ ดูค่าจริงได้ที่ `https://beatmint.party/api/raid/<เลขด่าน>` |
| มือถือผู้เล่นกระตุก ภาพไม่ลื่น | ให้กดปุ่ม "ลูกเล่น: เต็ม" ที่แถบบนจอเล่น (ข้าง 🔊) ให้เป็น "น้อย" เพลงเล่นต่อ คะแนนไม่เปลี่ยน และเครื่องจำค่าไว้ (เครื่องที่ตั้ง "ลดการเคลื่อนไหว" เริ่มที่ "น้อย" เอง) |
| ผู้เล่นไม่อยากให้สั่น | หน้าแรก หัวข้อ "ตั้งค่า" เอาติ๊ก "สั่นเบาๆ ตอนกดโดน" ออก (iPhone ไม่สั่นอยู่แล้ว) |
| ผู้เล่นไม่มีเสียง | เพิ่มเสียงเครื่อง iPhone ให้ดันสวิตช์ข้างเครื่องออกจากโหมดเงียบ แตะจอหนึ่งครั้ง แล้วดูปุ่ม 🔇/🔊 มุมจอเล่น |
| ปิดรอบไม่ได้ | อ่านบรรทัดใต้ปุ่ม: "…มีคนจ่ายเล่น…" ให้คนจ่ายเล่น 1 คน / "ปิดรอบได้หลัง …" ให้รอ / "ปิดรอบไม่สำเร็จ: …" ให้เติม tKUB wallet เจ้าของด่านแล้วกดใหม่ |
| browser จำเว็บเก่า | กด Ctrl+Shift+R ถ้ายังเก่า F12 → Application → Storage → "Clear site data" แล้ว reload บนมือถือให้ปิด tab แล้วเปิดใหม่ 2 ครั้ง |
| ผู้เล่นจ่ายแล้วหลุด | กลับไปหน้าด่าน กด "เล่นรอบที่จ่ายไว้แล้ว" ไม่ต้องจ่ายใหม่ |

## 5. ถอยกลับ

| ได้อะไร | main (ตอนนี้) | ก่อนลูกเล่นรอบ 2 (`de56e0e`) | ชุด rollback-1214 |
|---|---|---|---|
| สร้างด่านจาก /host, บอส raid, TOP DAMAGE, guest ไม่ต้องมี wallet, เพลงสำรอง | ✓ | ✓ | ✓ |
| ลูกเล่นตอนโดน/พลาด + เสียง effect | ✓ | ✓ | ✓ |
| ลูกเล่นรอบ 2 (FEVER!, Minty, สั่น, ปุ่ม "ลูกเล่น: เต็ม/น้อย") | ✓ | – | – |
| ส่งคะแนนอัตโนมัติ | ✓ | ✓ | – |
| Boss Rush 3 ร่าง + "ปิดรอบ + บอสใหม่" บนจอ host | ✓ | ✓ | – |
| ต้อง build ใหม่ | ✓ | ✓ | ไม่ต้อง (เร็วสุด) |

ลูกเล่นรอบ 2 มีปัญหาแค่บางเครื่อง ให้ผู้เล่นกด "ลูกเล่น: น้อย" ก่อน (ข้อ 4) ถอยเมื่อจำเป็นจริงเท่านั้น

**ไปก่อนลูกเล่นรอบ 2** (หยุด `just tunnel-named` ด้วย Ctrl+C ก่อน):

```
git status
git checkout de56e0e
just tunnel-named
```

`git status` มีไฟล์แก้ค้าง (`M`) checkout จะไม่ผ่าน ไฟล์ `??` ไม่เป็นไร git จะขึ้นคำเตือน `detached HEAD` ไม่ต้องสนใจ กลับ: Ctrl+C แล้ว `git checkout main` และ `just tunnel-named`

**ไปชุด rollback-1214** (build 13 ธ.ค. 17:55 ไม่ต้อง build): หยุด `just tunnel-named` ก่อน แล้วเปิด 2 terminal

```
just --command env PORT=8787 \
  WEB_DIR=target/rollback-1214/web-dist \
  PUBLIC_BASE_URL=https://beatmint.party \
  target/rollback-1214/beatmint-server
```

```
cloudflared tunnel --config ~/.cloudflared/beatmint.yml \
  --no-autoupdate --protocol http2 run beatmint
```

`just --command` โหลด `.env` ให้ ปิดชุดนี้ด้วย Ctrl+C ทั้ง 2 terminal

## 6. ค่าใน .env ที่ปรับได้วันงาน

| ชื่อ | ความหมาย | ถ้าว่างไว้ |
|---|---|---|
| `PUBLIC_CREATE` | ผู้เล่นสร้างด่านจากหน้าแรกได้ไหม (`1`/`0`) `0` = สร้างได้เฉพาะจอ host | `1` |
| `PUBLIC_SONG_COOLDOWN_SECS` | ผู้เล่นหนึ่งคนต้องรอกี่วินาทีก่อนสร้างเพลงใหม่ | `180` |
| `PUBLIC_SONGS_PER_HOUR` | เพลงใหม่จากผู้เล่นทุกคนรวมกันต่อชั่วโมง (จอ host ไม่นับ) | `20` |
| `BOSS_TIERS` | จำนวนร่างบอส 1–3 ถ้า `1` เป็น raid แบบเดิม | `3` |
| `LLM_ORDER` | ลำดับ LLM เช่น `claude,gemini` ตัวที่ไม่ใส่จะไม่ถูกถาม | `gemini,claude` |
| `ELEVENLABS_MAX_CONCURRENCY` | คำขอ ElevenLabs พร้อมกันสูงสุด (แผน Starter รับได้ 3) | `3` |
| `EXPLORER_URL` | ที่อยู่ explorer สำหรับลิงก์ธุรกรรม ใส่แค่โดเมน เช่น `https://testnet.kubscan.com` ไม่ต้องมี `/tx/` | chain 25925 ใช้ `https://testnet.kubscan.com` ส่วน chain อื่นไม่มีลิงก์ |

แก้แล้ว restart ตอนพักระหว่างรอบ (ใน nano: แก้แล้ว Ctrl+O, Enter, Ctrl+X) ที่อยู่และ QR เหมือนเดิม:

```
# Ctrl+C ที่ terminal ของ just tunnel-named ก่อน
nano .env
just tunnel-named
```

## 7. หลังงาน

- กด Ctrl+C ที่ terminal ของ `just tunnel-named` ปิดทั้ง tunnel และ server
- ElevenLabs: ยกเลิกแผน Starter **ก่อน 3 ม.ค.**
- beatmint.party: ปิด auto-renew ที่เว็บที่จดโดเมน
- Tencent Cloud: ปิด Auto Payment
- ลบไฟล์ `new keypair.txt` ถ้าจำที่ไม่ได้ให้หาด้วยคำสั่งนี้ แล้ว `rm` ตาม path ที่เจอ:
  ```
  find ~ /mnt/c/Users -name 'new keypair.txt' 2>/dev/null
  ```
