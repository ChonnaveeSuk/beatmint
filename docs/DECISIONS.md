# BeatMint — บันทึกการตัดสินใจ

เรื่องที่เลือกแล้วว่าทำหรือไม่ทำ พร้อมเหตุผล เพื่อไม่ต้องถกซ้ำ เรียงจากใหม่ไปเก่า

## 2026-12-13 · ElevenLabs: เรียกพร้อมกันได้ไม่เกิน 3 ผ่านประตูเดียว

`just boss-smoke` ของจริงล้มที่เสียงบอสประโยคที่ 4: `429 concurrent_limit_exceeded` แพ็กเกจ Starter ให้เรียกพร้อมกันได้ 3 ครั้ง

- ทุกการเรียก ElevenLabs (Music, TTS) ผ่าน `crates/server/src/gate.rs` ตัวเดียว ทั้งใน server และ `beatmint-ai` จำนวนอ่านจาก `ELEVENLABS_MAX_CONCURRENCY` (ค่าเริ่มต้น 3) ของใหม่ที่จะเรียก ElevenLabs ต้องเรียกผ่าน `Providers::elevenlabs`
- ลำดับคิว: เพลงและเสียงบอสได้ก่อนเสียงพากย์ผลการเล่น เสียงพากย์ที่รอคิวเกิน 3 วินาทีถูกข้าม (ผู้เล่นเห็นข้อความอย่างเดียว) เพราะเสียงที่มาช้าจะทับจังหวะเกม
- `429 concurrent_limit_exceeded` ลองใหม่ได้ 3 ครั้ง รอ 400, 800, 1600 ms โดยยังถือที่ในคิวไว้ กรณีนี้เกิดได้เมื่อมีโปรแกรมอื่นใช้บัญชีเดียวกันอยู่ (เช่นรัน `beatmint-ai` ขณะ server เปิด) 429 แบบอื่น เช่นเครดิตหมด ไม่ลองใหม่
- ประตูนี้นับเฉพาะใน process เดียว server กับ `beatmint-ai` ที่รันพร้อมกันมีคนละประตู ช่วงแสดงจริงอย่ารัน `just warm-commentary` หรือ smoke ขณะมีคนเล่น

## 2026-12-13 · LLM_ORDER และ CLAUDE_MODEL

- `LLM_ORDER` (เช่น `claude,gemini`) กำหนดลำดับ provider ค่าเริ่มต้น `gemini,claude` ตัวที่ไม่อยู่ในรายการไม่ถูกเรียกแม้มี key ชื่อที่ไม่รู้จักถูกข้ามพร้อมคำเตือนตอนเริ่ม ถ้าไม่เหลือชื่อที่ใช้ได้จะกลับไปใช้ค่าเริ่มต้น
- Claude ใช้โมเดลจาก `CLAUDE_MODEL` ค่าเริ่มต้นเปลี่ยนจาก `claude-opus-5-5` เป็น `claude-haiku-5-5` เพราะเร็วและถูกกว่า งานเป็น JSON สั้นๆ และคนดูรออยู่ เอกสาร Anthropic (อ่าน 13 ธ.ค.) ยืนยันว่า Haiku 5.5 รับ `output_config.effort` และ `output_config.format` แบบ `json_schema` **ยังไม่ได้เรียก Claude จริง** เพราะบัญชียังไม่มีเครดิต
- ตัวแปรเดิม `ANTHROPIC_MODEL` และ `ANTHROPIC_COMMENTARY_MODEL` เลิกอ่านแล้ว (ไม่มีใน `.env` ที่ใช้อยู่) ทุกงานของ Claude ใช้รุ่นเดียวกัน
- `just ai-check` แสดงลำดับที่ใช้จริง (เฉพาะตัวที่มี key) พร้อมชื่อโมเดล และบอกตัวที่อยู่ในลำดับแต่ไม่มี key

## 2026-12-13 · Gemini: reasoning_effort และการรวมคำขอ

**ตัดสินใจ:** ส่ง `reasoning_effort: "none"` ไป Gemini เป็นค่าเริ่มต้น (เปลี่ยนได้ด้วย `GEMINI_REASONING_EFFORT` ใน `.env`; `default` = ไม่ส่งค่า) และด่านบอสเรียก LLM **ครั้งเดียว** ได้ทั้งแผนเพลงและบอส

### เอกสารของ Gemini (อ่าน 13 ธ.ค., หน้า OpenAI compatibility และ Thinking)

- `gemini-4-hydrogen` คิดระดับ `high` เป็นค่าเริ่มต้น รับ `low`, `medium`, `high`, `xhigh`
- เอกสารบอกว่า Gemini 4 ปิดการคิดไม่ได้ และ `none` ใช้ได้กับรุ่น 2.5 เท่านั้น แต่ **API จริงรับ `none` กับ `gemini-4-hydrogen`** (ตอบ 200) เอกสารไม่ได้บอกว่าถูกแปลงเป็นระดับไหน
- `minimal`: ตารางหน้า OpenAI บอกว่าแปลงเป็น `low` แต่ API จริงตอบ `400 Thinking level MINIMAL is not supported for this model`

### ผลวัด (`just gemini-timing`, 13 ธ.ค., 17 คำขอ, แพ็กเกจฟรี)

คำขอเดียวกับที่ด่านบอสใช้จริง (แผนเพลง + บอสใน JSON เดียว) สลับ prompt 3 แบบ เว้น 4 วินาที รอได้สูงสุด 25 วินาทีเพื่อดูเวลาจริงของคำตอบที่ช้า ทุกคำตอบที่ได้กลับมาเป็น JSON ถูกต้องตาม schema และบอสผ่านกฎ

| `reasoning_effort` | เวลาแต่ละครั้ง (วินาที) | ทันใน 8 วิ |
|---|---|---|
| `none` | 5.14 · เกิน 25 · 20.45 · 4.89 · 3.70 | 3 จาก 5 |
| ไม่ส่งค่า (= `high`) | เกิน 25 · เกิน 25 · 7.45 · 6.52 · 8.23 | 2 จาก 5 |
| `low` | 15.20 · 10.43 · 14.53 · 6.43 · (429 โควตา) | 1 จาก 4 |
| `medium` | เกิน 25 | 0 จาก 1 |
| `minimal` | 400 ไม่รองรับ | – |

- `none` เร็วที่สุดเมื่อตอบ (3.7–5.1 วินาที) และทันใน 8 วินาทีบ่อยที่สุด จึงเลือกค่านี้
- **Gemini แพ็กเกจฟรีแกว่งมาก** ไม่ว่าใช้ค่าไหน: `none` ยังเกิน 8 วินาที 2 ใน 5 ครั้ง และคำขอที่ 16 โดน 429 โควตาแล้ว ตัวอย่างน้อย (4–5 ครั้งต่อค่า) ลำดับ `low` ช้ากว่าไม่ส่งค่าอาจเป็นแค่ความแกว่ง สิ่งที่เชื่อได้คือ: ต้องมี provider ตัวถัดไปหรือโหมดสำรองรับเสมอ
- เหลือโควตาการวัดอีก 3 ครั้งที่ไม่ได้ใช้ (หยุดเมื่อเริ่มโดน 429)

### กฎในโค้ด (`providers.rs`)

- ไม่มีการจำว่า "ใช้ค่านี้ตลอดจากนี้" แล้ว จำแค่ผลครั้งล่าสุดของแบบส่งค่าและแบบไม่ส่งค่า: ถ้าส่งค่าแล้ว timeout หรือช้ากว่าแบบไม่ส่ง คำขอถัดไปไม่ส่งค่า ถ้าแบบไม่ส่งกลับช้ากว่าหรือ timeout ก็กลับมาส่งค่า และลืมทั้งหมดหลัง 5 นาที (กลับไปใช้ค่าเริ่มต้น) เพราะความเร็วของ Gemini เปลี่ยนเป็นช่วงๆ
- API ตอบ 400 กับค่า `reasoning_effort` → ไม่ส่งค่านั้นอีกตลอดการรัน
- 429 และ 5xx ไม่ถูกนับว่าเป็นความผิดของค่า `reasoning_effort` (ค่าเดิมยังใช้ต่อ) ทุกกรณียังข้ามไป provider ตัวถัดไปทันที ไม่ retry
- ด่านบอส: `Providers::level` ขอแผนเพลงและบอสในคำขอเดียว (เดิม 2 คำขอ) ถ้า JSON ขาดส่วนใดหรือไม่ตรง schema → provider ตัวถัดไป ถ้าแผนเพลงใช้ได้แต่บอสผิดกฎเนื้อหา (ยาวเกิน, คำต้องห้าม, มีตัวเลข) → **ใช้แผนเพลงนั้นกับบอสสำเร็จรูป ไม่ถามตัวถัดไป** เพราะการถามใหม่ทั้งก้อนทำให้คนดูรอเพิ่มอีกหลายวินาทีเพื่อบอสตัวเดียว
- ถ้าไม่มี LLM ตัวไหนตอบ ใช้แผนเพลงและบอสสำเร็จรูปทันที ไม่ถาม LLM ซ้ำเพื่อบอส (เดิมเสียอีก 8 วินาที)
- เพลงที่มีอยู่ก่อนแล้วแต่ยังไม่มีบอส ยังใช้คำขอบอสอย่างเดียว (`Providers::boss`) เหมือนเดิม
- ข้อความ error ของ provider ใน log เหลือ `HTTP <status> <code>: <ข้อความไม่เกิน 120 ตัวอักษร>`

## 2026-12-13 · LLM: Gemini ก่อน แล้ว Claude แล้วโหมดสำรองในตัว · ตัด Tencent Hy

**ตัดสินใจ:** ลำดับ provider ของ LLM (แผนเพลง, บอส, บทพากย์) คือ Gemini → Claude → โหมดสำรองในตัว (`fallback_plan`, บอสสำเร็จรูป, บทพากย์สำเร็จรูป)

- Gemini เรียกผ่าน endpoint แบบ OpenAI: `POST https://generativelanguage.googleapis.com/v1beta/openai/chat/completions`, header `Authorization: Bearer <GEMINI_API_KEY>`, โมเดลจาก `GEMINI_MODEL` (ค่าเริ่มต้น `gemini-4-hydrogen`)
- ขอ `response_format: json_object` และแนบ JSON Schema ไว้ในคำสั่ง แล้ว **ตรวจคำตอบกับ schema เดิมทุกครั้งก่อนใช้** (ชนิดข้อมูล, field ที่ต้องมี, ห้ามมี field เกิน) ตามด้วยการตรวจขอบเขตเดิม (ความยาว, คำหยาบ, ตัวเลขในบทพูด)
- timeout 8 วินาที เรียกครั้งเดียว ไม่ retry: 429, 5xx, timeout, JSON ผิดรูปแบบ หรือคำตอบถูกตัด → ข้ามไป Claude ทันที (log ขึ้น `FALLBACK:`) ถ้า Claude ไม่มี key หรือล้มด้วย → โหมดสำรองในตัว
- ~~ถ้าคำตอบใช้เกิน 4 วินาที คำขอถัดไปส่ง `reasoning_effort: "low"` ตลอด~~ เลิกใช้แล้ว ดูหัวข้อ "Gemini: reasoning_effort และการรวมคำขอ" ด้านบน

**เหตุผล:** บัญชี Anthropic ยังไม่มีเครดิต (เคยได้ 400 "credit balance is too low") Gemini มีแพ็กเกจฟรีให้ใช้ทันที แต่มีโควตา (429) จึงต้องมีทางลงที่ไม่ทำให้คนดูรอ: ล้มแล้วไปตัวถัดไปเลย ไม่วน retry

**ทดสอบกับบริการจริงแล้ว (13 ธ.ค.):** ชื่อโมเดล `gemini-4-hydrogen` และ `response_format: json_object` ใช้ได้ ผลวัดเวลาอยู่ในหัวข้อ "Gemini: reasoning_effort และการรวมคำขอ"

### ไม่ทำ Tencent Hy provider

**ตัดสินใจ:** ตัดออกจากแผน ไม่มีโค้ดส่วนนี้ใน repo

**เหตุผล:** บัญชี Tencent Cloud ต้องกันเงินไว้ $30 ก่อนจึงจะเปิดใช้โมเดล Hunyuan ได้ ไม่คุ้มสำหรับ provider สำรองตัวที่สามในงานที่เหลือ 2 วัน Gemini (ฟรี) + Claude + โหมดสำรองในตัวครอบคลุมแล้ว

## 2026-12-13 · /host: server เป็นคน mint ไม่บังคับ MetaMask

**ตัดสินใจ:** ด่านที่สร้างจากหน้า `/host` ให้ server ส่งธุรกรรม `mint` เองผ่าน `POST /api/host/mint` ด้วย key ที่มีอยู่แล้วใน `.env`: ใช้ `CREATOR_PRIVATE_KEY` ถ้ามี ไม่มีก็ใช้ `DEPLOYER_PRIVATE_KEY` (ตอนนี้ `.env` มีแต่ `DEPLOYER_PRIVATE_KEY` จึงใช้ตัวนี้) ไม่มีการสร้าง key ใหม่ ปุ่ม MetaMask ยังอยู่เป็นทางเลือก: ถ้าผู้จัดเชื่อม wallet ไว้ จะมีช่องติ๊ก "mint ด้วย wallet ของฉันแทน"

**เหตุผล**
- บนเวที หน้า `/host` อยู่บนจอโปรเจกเตอร์ popup ของ MetaMask ต้องมีคนกดยืนยันที่เครื่องนั้นทุกครั้ง และถ้า extension ล็อก ผิด network หรือ popup ไม่ขึ้น การสร้างด่านจะค้างต่อหน้าคนดู
- เครื่องที่เปิด `/host` อาจไม่ใช่เครื่องที่มี wallet ของผู้จัด (เช่น เครื่องของสถานที่) server mint ทำให้เปิดจากเครื่องไหนก็ได้ที่รู้รหัส host
- key อยู่ที่ server อยู่แล้ว ไม่ต้องเพิ่มความลับใหม่ และไม่มี key ไปอยู่ใน browser

**ผลที่ตามมา (ยอมรับแล้ว)**
- เจ้าของด่าน (creator) บน chain คือ wallet ของ server ไม่ใช่ของผู้จัด ส่วนแบ่ง 70% ของค่าเล่นจึงเข้า wallet นั้น และ wallet นั้นเป็นคนปิดรอบได้ หน้า `/host` บอก address นี้ไว้ใต้ช่องพิมพ์
- wallet นั้นจ่าย gas ต้องมี tKUB (`just balances`)
- ใครรู้รหัส host สั่ง mint ได้ จึงผูกกับ `HOST_PASSCODE` (หัวข้อถัดไป) และ mint ได้เฉพาะด่านที่ server เก็บ beatmap กับเพลงไว้ครบแล้ว token URI สร้างที่ server เอง ไม่รับจาก browser
- ถ้า key ตัวนี้เป็น wallet เดียวกับ `RELAYER_PRIVATE_KEY` server จะไม่ mint ให้ (nonce จะชนกับธุรกรรมของ guest) แล้วเตือนตอนเริ่ม
- กัน mint ซ้ำด้วยรายการในหน่วยความจำ (hash → level id): กดซ้ำหรือ retry ได้ด่านเดิม แต่ถ้า restart server แล้วสั่ง mint hash เดิมอีก จะได้ NFT ใบที่สอง

## 2026-12-13 · HOST_PASSCODE กันหน้า /host

**ตัดสินใจ:** หน้า `/host` และ API ที่มีแต่ `/host` ใช้ ต้องส่งรหัสใน header `x-host-passcode`: `POST /api/host/session` (ตรวจรหัส), `POST /api/host/songs` (แต่งเพลง+บอสให้ทั้งห้อง), `POST /api/host/mint` ถ้า server ไม่ได้ตั้ง `HOST_PASSCODE` ทั้งสามตัวตอบ 503 หน้า `/host` ขึ้นว่าปิดอยู่ และ `just doctor` กับ log ตอนเริ่ม server เตือน

- เทียบรหัสแบบ constant-time: hash ทั้งสองฝั่งด้วย keccak256 แล้วเทียบทุก byte เวลาที่ใช้จึงไม่ขึ้นกับตำแหน่งที่ผิดหรือความยาวรหัส
- ใส่ผิดเกิน 5 ครั้งใน 1 นาที (ครั้งที่ 6) IP นั้นถูกบล็อก 60 วินาที ระหว่างนั้นใส่ถูกก็ไม่ผ่าน IP อ่านจาก `cf-connecting-ip` / `x-forwarded-for` เฉพาะเมื่อ connection มาจากเครื่องเดียวกัน (tunnel, proxy) ถ้าต่อตรงเข้ามาใช้ address ของ connection เพราะ header ปลอมได้
- รหัสไม่ถูก log ไม่อยู่ใน URL ไม่อยู่ในข้อความ error browser เก็บไว้ใน sessionStorage ของ tab นั้น (ปิด tab แล้วหาย)
- ผู้เล่นที่สแกน QR ไม่ต้องใช้รหัส: หน้าด่าน, จ่ายเงิน, เล่น, ส่งคะแนน, `GET /api/raid/{level}` และ `POST /api/raid/join` เปิดเหมือนเดิม มี test ยืนยัน

**สิ่งที่ไม่ได้กันด้วยรหัส และเหตุผล**
- **"เปิด raid" ไม่มี API แยก:** raid ของด่านเกิดเองเมื่อมีคนดูด่านนั้นครั้งแรก และมือถือผู้เล่นต้องอ่านสถานะบอสได้โดยไม่มีรหัส จึงกันไม่ได้โดยไม่ทำให้ผู้เล่นใช้ไม่ได้ สิ่งที่กันคือหน้า `/host` (จอที่เลือกด่านและโชว์ QR) กับการสร้างด่านใหม่
- **`POST /api/songs` และการอัปโหลดด่าน (`PUT /api/levels/…`) ยังเปิด:** เป็นทางที่ผู้เล่นทั่วไปสร้างด่านของตัวเองจากหน้าแรกแล้ว mint ด้วย wallet ตัวเอง ซึ่งเป็นตัวผลิตภัณฑ์ ไม่ใช่ของ host
- ข้อมูลบนจอ host (อันดับ, เงินรางวัล) อ่านจาก chain ซึ่งเป็นสาธารณะอยู่แล้ว รหัสกันการ "ใช้จอ host" ไม่ได้ทำให้ข้อมูลนั้นเป็นความลับ

## 2026-12-13 · ปิด Boss Raid Phase 4 และสิ่งที่ตัดออก

**สถานะ:** Phase 4 (ผู้จัดสร้างด่านถัดไปจาก `/host`) ปิดแล้ว งานที่ค้างใน commit WIP `465d903` มีสองอย่าง: test raid ที่ไม่นิ่ง (แก้แล้วใน `861fb50`) และการรัน test ทั้งชุดซ้ำ

**ตัดออก ไม่ทำก่อนงาน 15 ธ.ค.**
| เรื่อง | เหตุผล |
|---|---|
| HP บอสลดสดระหว่างเพลง | damage นับเมื่อ server replay log ตอนเซ็นคะแนน (กันโกง) ถ้าจะลดสดต้องเชื่อตัวเลขจาก browser หรือ stream input ขึ้น server ทั้งสองทางเสี่ยงเกินไปใน 2 วัน จอ host จึงขยับเมื่อแต่ละคนเล่นจบ |
| ขั้นตอนดูตัวอย่างด่านก่อน mint บน `/host` | บนเวทีต้องการขั้นตอนเดียว: พิมพ์ → ได้ QR ถ้าด่านออกมาไม่ดี สร้างใหม่หรือเลือกด่านเดิมได้ |
| คิว prompt จากผู้ชม | ไม่อยู่ในรายการปิดงาน |
| จำด่านที่ server mint ข้ามการ restart | ดูหัวข้อ server mint ด้านบน |

## 2026-12-01 · ไม่ทำป้าย KYC จาก KYC registry ของ KUB

**ตัดสินใจ:** ข้าม ไม่แสดงป้าย "ยืนยันตัวตนแล้ว" และไม่ใช้ KYC เป็นเงื่อนไขใน contract

**เหตุผล**
- KUB มี registry ให้อ่าน (`kycsLevel(address)`, testnet `0x988bC9c05f0e0fBC198a5DB0Bd62ca90DC3e1b05`) แต่เอกสารไม่นิยามว่าแต่ละ level หมายถึงอะไร มีเพียงตัวอย่าง `acceptedKYCLevel = 4`
- เอกสารไม่บอกวิธีที่ address บน testnet จะได้ KYC level และ address ทดสอบที่ลองอ่านได้ค่า 0
- ยังไม่มี KUB Wallet ที่ผ่าน KYC ไว้ทดสอบ ป้ายจึงน่าจะว่างตลอดการ demo บน testnet
- ถ้าใช้เป็นเงื่อนไขใน contract wallet ที่ใช้ demo จะรับรางวัลไม่ได้

**จะกลับมาพิจารณาเมื่อ:** มี KUB Wallet ที่ผ่าน KYC และอ่าน `kycsLevel` บน testnet ได้ค่ามากกว่า 0 (งานประมาณ 2–3 ชั่วโมง แบบอ่านอย่างเดียว ไม่แตะ contract)

## 2026-12-01 · ฟีเจอร์เฉพาะของ KUB อื่นๆ ที่สำรวจแล้วยังไม่ทำ

| ฟีเจอร์ | สถานะ | เหตุผลสั้นๆ |
|---|---|---|
| NEXT SDK (KUB Wallet) | ยังไม่ตัดสิน | ต้องเพิ่มฟังก์ชันคู่ขนานใน contract และ deploy ใหม่ เอกสารไม่บอกว่าใครจ่าย gas รอ Client ID จาก KUB Playground เพื่อทดลองก่อน |
| KAP-721 / KAP-20 | ไม่ทำ | Committee และ Admin ย้ายหรืออนุมัติ token ของผู้เล่นได้ และ test เดิมต้องแก้มาก |
| KUB Layer 2 | ไม่ทำ | เอกสารมีแค่ RPC กับ chain ID ไม่รู้ว่ากติกา hackathon นับหรือไม่ |
| ย้าย EVM เป็น `shanghai` | ไม่ทำ | testnet รองรับแล้วหลัง hardfork Zurich แต่ mainnet ยังไม่อัปเกรด `paris` ใช้ได้ทั้งสองที่ |

## 2026-12-01 · ค่าธรรมเนียม transaction

**ตัดสินใจ:** เว็บบวกเผื่อ 20% จากราคาที่ RPC รายงานทุกครั้ง ทั้งแบบ legacy และ EIP-1559

**เหตุผล:** หลัง hardfork Zurich testnet มี base fee และ `eth_gasPrice` ตอบเท่ากับ base fee พอดี ถ้า base fee ขยับขึ้นระหว่างที่ transaction รออยู่ transaction จะค้าง ซึ่งรับไม่ได้บนเวที ส่วนเกินของแบบ EIP-1559 ไม่ถูกเก็บจริง ส่วนแบบ legacy จ่ายแพงขึ้น 20% ซึ่งบน testnet ไม่มีต้นทุน

## Relayed score and prize calls carry no player signature (2 Dec 2026)

`payToPlayFor` checks the player's EIP-712 signature because it moves the player's USDT.
`submitScoreFor` and `claimPrizeFor` can be sent by anyone and take no player signature:

- `submitScoreFor` only records a score for the player who paid for that play, and only with
  the server's signature over (level, player, play, score). The sender gains nothing.
- `claimPrizeFor` pays the round's winner, never the sender.

Cost of this choice: someone else can submit a player's signed score or trigger a winner's
payout earlier than they would have. Neither changes who gets what. Adding player signatures
would cost one more signing step per play on phones. Revisit if the user wants it.
