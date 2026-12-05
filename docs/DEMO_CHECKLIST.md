# BeatMint — Demo checklist

ใช้ก่อนขึ้นเวที (15 ธ.ค. 2026) รายการที่มี ⏳ คือส่วนที่ยังไม่ได้ทำ ณ วันที่เขียน (1 ธ.ค.) และต้องกลับมาเติมเมื่อ Phase 4 และการ deploy testnet เสร็จ

**วันงานรันด้วย `just preview` เท่านั้น** (เปิดที่ `http://localhost:4173`) ไม่ใช้ `just dev`: `just preview` คือ build จริงที่มี offline cache และรัน server ให้ด้วย ส่วน `just dev` ไม่มี offline cache และช้ากว่า

## ตัวเลขที่วัดแล้ว (1 ธ.ค.)

| รายการ | ค่า |
|---|---|
| โหลดหน้าแรก (gzip) | ประมาณ 300 KB: JS 80 KB, WASM 167 KB, ฟอนต์ ~55 KB, CSS 3 KB |
| โหลดทั้งหมดรวมตัวเกม (gzip) | ประมาณ 470 KB (ตัวเกม PixiJS 92 KB + renderer โหลดตามหลัง) และอีก 65 KB สำหรับส่วน wallet/contract เมื่อ server ตั้งค่า chain ไว้ |
| สร้าง beatmap เพลง 60 วินาที ใน WASM | median 152 ms (Node/V8) |
| Offline หลังโหลดครั้งแรก | ใช้ได้ ทดสอบโดยปิด server แล้ว reload และเล่นเพลงตัวอย่างจนเข้าเกม |

บนเน็ต 1 Mbps หน้าแรกใช้ราว 3 วินาที ถ้าจำเป็นต้องลดอีก ตัวเลือกคือเอา `serde_json` ออกจาก WASM (ประหยัดได้ราว 40–60 KB gzip โดยประมาณ ยังไม่ได้วัด) ซึ่งยังไม่คุ้มทำตอนนี้

## คืนก่อนงาน

- [ ] `git pull` แล้ว `just test` ผ่านทั้งหมด
- [ ] `just preview` แล้วเปิด `http://localhost:4173` ในเบราว์เซอร์ที่จะใช้จริง **หนึ่งครั้งขณะมีเน็ต** เพื่อให้ service worker เก็บไฟล์ครบ
- [ ] ปิด Wi-Fi แล้ว reload: หน้าต้องขึ้น และกด "ใช้เพลงตัวอย่าง" → START เล่นได้
- [ ] วางเพลงสำรองไว้ใน `web/public/fallback/` และใส่ชื่อใน `manifest.json` (ดูหัวข้อด่านสำรอง) แล้ว build ใหม่ **ใช้ได้เฉพาะเพลงที่สร้างจาก ElevenLabs เท่านั้น ห้ามใช้เพลงที่มีลิขสิทธิ์**
- [ ] ชาร์จ laptop เต็ม เตรียมสายชาร์จ, สาย HDMI/USB-C, **หูฟังหรือสายเสียงแบบมีสาย**
- [x] สร้าง SCORE_SIGNER และ deploy contracts ขึ้น testnet — ทำแล้ว 5 ธ.ค. 2026 (ดูหัวข้อ "Contract บน KUB Testnet")
- [ ] ⏳ wallet สำหรับ demo 2 ใบ (ผู้สร้างด่าน, ผู้เล่น) มี tKUB ใบละอย่างน้อย 1 tKUB — faucet ให้ 5 tKUB ต่อ 24 ชม. ต้องขอล่วงหน้า
- [ ] ⏳ กดปุ่ม `+100 USDT` ที่แถบ wallet ให้ทั้ง 2 wallet (ได้ 100 USDT ต่อชั่วโมง)
- [ ] ⏳ สร้างด่านจริงไว้ล่วงหน้า 2–3 ด่านและ mint ให้เรียบร้อย เผื่อ API ช้าบนเวที
- [ ] ⏳ ตรวจเครดิต ElevenLabs และ Anthropic ว่าพอสำหรับสร้างเพลงอย่างน้อย 10 ครั้ง

## ก่อนขึ้นเวที 30 นาที

### เบราว์เซอร์
- [ ] ใช้ Chrome หรือ Edge รุ่นล่าสุด (ทดสอบแล้วเฉพาะ Chromium; Firefox และ Safari ยังไม่ได้ทดสอบ)
- [ ] เปิดโหมด debug ในหน้าตั้งค่า แล้วเริ่มเล่น ดูบรรทัด `renderer`: ควรเป็น `webgpu` ถ้าเป็น `webgl` ก็เล่นได้ปกติ
- [ ] ดูบรรทัด `clock step` ใน debug (แสดง min / median / max หลังเล่นไปราว 2 วินาที): median ควรไม่เกิน 12 ms ถ้าเกิน ให้เปิดตัวเลือก "นาฬิกาละเอียด" ในหน้าตั้งค่า แล้ว **calibrate ใหม่** และเล่นเพลงตัวอย่างดูว่าค่าเฉลี่ยในหน้า Result ยังใกล้ 0 ถ้าเปิดแล้วแย่ลงให้ปิดและเปลี่ยนอุปกรณ์เสียงแทน
- [ ] ปิด tab อื่น ปิด extension ที่ดักคีย์ ปิดการแจ้งเตือนของระบบ (Do Not Disturb)
- [ ] ตั้งจอ external เป็น mirror ไม่ใช่ extend และซูมเบราว์เซอร์ 100%
- [ ] **ปิด debug ก่อนเล่นจริง** ผลที่เล่นในโหมด debug หรือ AUTO PLAY ส่งคะแนนขึ้น chain ไม่ได้ (ปุ่ม PAY TO PLAY จะถูกปิดไว้ขณะเปิด debug)

### เสียง
- [ ] ต่อเสียงผ่าน**สาย**เท่านั้น ห้ามใช้ Bluetooth (ดีเลย์ 150 ms ขึ้นไปและไม่คงที่)
- [ ] ถ้าต่อเข้าระบบเสียงของงาน ให้ทดสอบกับระบบนั้นจริง เพราะ mixer และลำโพงเพิ่มดีเลย์
- [ ] ได้ยินเสียงเพลงตัวอย่างชัดจากจุดที่ยืนเล่น

### Audio offset
- [ ] เข้า CALIBRATE **หลังจาก**ต่ออุปกรณ์เสียงของเวทีแล้ว ทำ 2 รอบ ค่าควรต่างกันไม่เกิน 10 ms และค่าแกว่งไม่เกิน ±30 ms
- [ ] เล่นเพลงตัวอย่างระดับ EASY หนึ่งรอบ หน้า Result ควรได้ค่าเฉลี่ยไม่เกิน ±10 ms ถ้าเกิน กดปุ่ม "ปรับ offset" แล้วเล่นซ้ำ
- [ ] ทุกครั้งที่เปลี่ยนอุปกรณ์เสียง ต้อง calibrate ใหม่ (ค่าเก็บในเบราว์เซอร์นั้นเครื่องนั้น)

### Chain ⏳ (contract อยู่บน testnet แล้ว; บน testnet ทดสอบแค่อ่านค่า, faucet และ relayer ตั้งค่า guest หนึ่งครั้ง ส่วน mint / จ่าย / ส่งคะแนน / ปิดรอบ ทดสอบบน anvil เท่านั้น)
- [ ] RPC ตอบ: `cast chain-id --rpc-url https://rpc-testnet.bitkubchain.io` ได้ `25925`
- [ ] wallet อยู่บน network KUB Testnet และเห็นยอด tKUB / USDT
- [ ] แถบ wallet ไม่ขึ้นคำเตือน "ผิด network" และท้ายหน้าแสดง `chain 25925`
- [ ] เดินครบหนึ่งรอบกับด่านที่ mint ไว้: PAY TO PLAY → เล่น → ส่งคะแนน → ปิดรอบ (รอ 60 วินาทีหลังการจ่ายครั้งแรก) → รับรางวัล → WITHDRAW
- [ ] ทุกขั้นขึ้นสถานะ "สำเร็จ" และลิงก์ "ดูบน KubScan" เปิดได้
- [ ] เปิดหน้า explorer ของ contract ค้างไว้อีก tab เผื่อโชว์ transaction

### ค่าธรรมเนียม transaction
- [ ] เปิด `/api/config` แล้วดูว่า `txType` เป็น `legacy` (ค่าเริ่มต้นบน KUB testnet และ mainnet; ไม่ต้องตั้ง `TX_TYPE` ใน `.env`)
- [ ] เว็บบวกเผื่อ 20% จากราคาที่ RPC รายงานทุกครั้ง ถ้า transaction ค้างนานผิดปกติให้ดูราคา gas ใน KubScan ก่อนสงสัยอย่างอื่น
- `TX_TYPE=auto` (EIP-1559) ทดสอบแล้วบน anvil เท่านั้น ห้ามเปิดในวันงานถ้ายังไม่ได้ลองบน testnet จริง

### Fallback ⏳
- [ ] ตั้ง `DEMO_FALLBACK=1` แล้วกดสร้างด่าน ต้องได้ด่านสำรองทันที
- [ ] รู้ว่าด่านสำรองใน build อยู่ตรงไหนของหน้าจอ (หัวข้อ "ด่านสำรอง" ใต้ช่องใส่เพลง)

## Contract บน KUB Testnet (chain 25925)

Deploy เมื่อ 5 ธ.ค. 2026 ด้วย legacy transaction ที่ gas 30 gwei ใช้ gas รวม 4,416,160 (0.1325 tKUB) ทั้งสามตัว verify บน KubScan แล้ว (solc 0.8.39, evm paris, optimizer 200)

| Contract | Address | Transaction ที่ deploy |
|---|---|---|
| MockUSDT | [`0x32db998a6c626B9236ee136fE144093D7e432CCA`](https://testnet.kubscan.com/address/0x32db998a6c626B9236ee136fE144093D7e432CCA) | [`0x91b62462…48d7`](https://testnet.kubscan.com/tx/0x91b6246221f902b8105e1df1803728bbc4d1c1774128877998cae6b8034748d7) |
| LevelNFT | [`0x647A5B538BC727939cCca48dBF8f07f7b9FA4Ac3`](https://testnet.kubscan.com/address/0x647A5B538BC727939cCca48dBF8f07f7b9FA4Ac3) | [`0x70408994…4c41`](https://testnet.kubscan.com/tx/0x70408994ed0319d26aca563fadd9126ee85172b5e91e62b7b180b16d92d84c41) |
| ArcadeVault | [`0x47d79E3A7181146599E0aA9AC9913D68f8eC6355`](https://testnet.kubscan.com/address/0x47d79E3A7181146599E0aA9AC9913D68f8eC6355) | [`0x16daede6…3842`](https://testnet.kubscan.com/tx/0x16daede6df188db3be81ef5758b806030c7cd0333011a3c6e54653bf6a063842) |

ค่าที่อ่านกลับจาก ArcadeVault: owner `0x5a6baDAF2E10a195020D99F46FCD3510bE73fdd5` (deployer), scoreSigner `0xe1948E84640Ddd3C339a88653501b87E9E0fE1D5`, playFee 1 USDT, minRoundDuration 60 วินาที, แบ่งผู้สร้าง 70% ค่า playFee และ minRoundDuration แก้ไม่ได้หลัง deploy ถ้าจะเปลี่ยนต้อง deploy ArcadeVault ใหม่ (ลบบรรทัด `ARCADE_VAULT_ADDRESS` ใน `.env` แล้วรัน `just deploy` จะใช้ MockUSDT และ LevelNFT เดิม)

Relayer คือ `0x46994227122956135FBc5752070Ee91860319b11` ดูยอด tKUB ของทุก wallet ด้วย `just balances`

ถ้าจะโหลด `.env` เข้า shell เอง ให้พิมพ์ `source ./.env` (มี `./`) คำสั่ง `source .env` จะค้นใน `PATH` ก่อน และบนเครื่องนี้ไปเจอไฟล์ชื่อ `.env` อีกไฟล์ใน `/mnt/c/WINDOWS/system32` จึงได้ตัวแปรว่าง คำสั่ง `just` ทุกตัวโหลด `.env` ของโปรเจกต์เองอยู่แล้ว

## Party mode (ทั้งห้องเล่นพร้อมกัน) ⏳ ยังไม่ได้ลองกับมือถือจริง

### เตรียม relayer (ครั้งเดียว ก่อน deploy หรือหลังก็ได้)
1. `cast wallet new` สร้าง wallet ใหม่สำหรับ relayer โดยเฉพาะ ห้ามใช้ wallet ที่ deploy หรือ SCORE_SIGNER
2. ใส่ private key ใน `.env` ที่ `RELAYER_PRIVATE_KEY=` แล้วขอ tKUB จาก faucet ให้ address นั้น
3. เปิด server แล้วดูบรรทัด `guest play is on · relayer 0x…` และ `/api/relayer` ต้องตอบยอด tKUB
4. หนึ่งคนเล่นหนึ่งรอบใช้ 4 transaction ครั้งแรก (faucet, permit, จ่าย, ส่งคะแนน) และ 2 ครั้งถัดไป ที่วัดได้จริงบน testnet (5 ธ.ค., gas 30 gwei): faucet + permit รวม 0.0054 tKUB ต่อ guest ใหม่หนึ่งคน ส่วนการจ่ายและส่งคะแนนยังไม่ได้วัดบน testnet ให้เล่นจริงหนึ่งรอบก่อนแล้วคูณจำนวนคน
   ตรวจซ้ำได้ด้วย `just relayer-smoke` ขณะ server เปิดอยู่ (ใช้ tKUB ของ relayer ประมาณ 0.0054 ต่อครั้ง)
5. ค่าจำกัดเริ่มต้น: 8 transaction ต่อ guest ต่อนาที, 600 รวมทั้งห้อง (`RELAYER_MAX_TX_PER_MINUTE`, `RELAYER_MAX_TX_PER_MINUTE_TOTAL`)

### เปิดให้มือถือเข้า
- ทางที่ง่ายสุด: `just tunnel` ได้ URL HTTPS สาธารณะพร้อม QR ไม่ต้องตั้งค่าเครือข่าย รายละเอียดและรายการทดสอบอยู่ใน `docs/MOBILE_TEST.md` ตัวเลือก hosting อยู่ใน `docs/HOSTING.md`
- ทางสำรองเมื่อไม่มีอินเทอร์เน็ต (Wi-Fi เดียวกัน):
- วันงาน: `just preview` ฟังทุก network interface อยู่แล้ว เปิด `http://<IP เครื่อง>:4173/#/host` บนเครื่องที่ต่อโปรเจกเตอร์ (อย่าเปิดด้วย `localhost` เพราะ QR จะชี้ไป localhost และหน้าจอจะเตือน)
- ซ้อมบน anvil: `just party` แล้วเปิด `http://<IP เครื่อง>:5173/#/host`
- เครื่องนี้เป็น WSL2: มือถือเข้า IP ของ WSL ตรงๆ ไม่ได้ เลือกทางใดทางหนึ่ง
  - เปิด mirrored networking: ใส่ `[wsl2]` กับ `networkingMode=mirrored` ใน `%UserProfile%\.wslconfig` แล้ว `wsl --shutdown`
  - หรือ forward port จาก PowerShell (admin): `netsh interface portproxy add v4tov4 listenport=4173 listenaddress=0.0.0.0 connectport=4173 connectaddress=<IP ของ WSL>` และเปิด port ใน Windows Firewall
- มือถือกับเครื่องต้องอยู่ Wi-Fi เดียวกัน และ Wi-Fi ต้องไม่กั้นเครื่องลูกข่ายออกจากกัน (Wi-Fi งานอีเวนต์มักกั้น: เตรียม hotspot ของตัวเองไว้)
- หน้านี้เป็น `http` ธรรมดา: เล่นได้ แต่โหมด offline (service worker) จะไม่ทำงานบนมือถือ

### ก่อนขึ้นเวที
- [ ] หน้า host แสดง QR, ชื่อด่าน และบรรทัด relayer ไม่ขึ้นสีเตือน
- [ ] สแกนด้วยมือถือหนึ่งเครื่อง: ขึ้นป้าย GUEST, กด PAY TO PLAY แล้วเข้าเกม, ส่งคะแนนแล้วขึ้นจอ host ภายในไม่กี่วินาที
- [ ] จอ host แสดง 10 อันดับแรกเท่านั้น (เท่าที่ contract เก็บ)
- [ ] ถ้ายอด relayer ต่ำกว่า `RELAYER_LOW_BALANCE` (ค่าเริ่มต้น 0.5 tKUB) จอ host จะเตือน ให้โอน tKUB เพิ่ม

### ข้อจำกัดของ guest
- key ของ guest อยู่ใน localStorage ของเบราว์เซอร์ ล้างข้อมูลเว็บหรือเปิดโหมดไม่ระบุตัวตนแล้วจะได้ wallet ใหม่ ใช้กับเหรียญทดสอบเท่านั้น
- guest จ่าย เล่น ส่งคะแนน และรับรางวัลได้ แต่ mint, ปิดรอบ และถอนรายได้ต้องใช้ wallet จริง
- faucet ให้ 100 USDT ต่อ wallet ต่อชั่วโมง พอสำหรับ 100 รอบ

## ถ้าแต่ละส่วนพัง

| อาการ | ทำทันที | ถ้ายังไม่หาย |
|---|---|---|
| เน็ตงานล่ม | เกมยังเปิดได้จาก cache เล่นด่านสำรองหรือเพลงตัวอย่าง | เปิด hotspot มือถือ เตรียมไว้ล่วงหน้า |
| ⏳ ElevenLabs ช้าหรือ error | ใช้ด่านที่สร้างและ mint ไว้ล่วงหน้า | เปิด `DEMO_FALLBACK=1` แล้ว restart server |
| ⏳ LLM error | เหมือนข้างบน | พิมพ์ prompt ที่เคย cache ไว้ (ผลเดิมคืนทันที) |
| กดปุ่มแล้วขึ้น "ล้มเหลว" | อ่านเหตุผลในบรรทัดสถานะ (เช่น USDT ไม่พอ, ยังปิดรอบไม่ได้) แล้วทำตาม | ถ้าเป็น "tKUB ไม่พอจ่ายค่า gas" สลับ wallet สำรอง |
| จ่ายแล้วเกมไม่ขึ้น / เผลอ reload | กลับไปหน้าด่าน กดปุ่ม "เล่นรอบที่จ่ายไว้แล้ว" ไม่ต้องจ่ายใหม่ | ถ้าไม่มีปุ่ม แปลว่ารอบถูกปิดไปแล้ว ต้องจ่ายใหม่ |
| ส่งคะแนนไม่ได้ | ดูข้อความ: debug/AUTO ต้องเล่นใหม่, ลายเซ็นหมดอายุให้กดส่งอีกครั้ง | ถ้า server ล่ม รัน `just preview` ใหม่ คะแนนของรอบนั้นส่งซ้ำได้ด้วยการกดปุ่มเดิม |
| ⏳ RPC ล่มหรือ tx ค้าง | โชว์การเล่นและ transaction เก่าบน explorer | เล่นแบบไม่ต่อ chain แล้วอธิบาย flow ด้วย transaction ที่ทำไว้ล่วงหน้า |
| ⏳ wallet tKUB หมด | สลับไปใช้ wallet สำรอง | ขอ faucet ไม่ทัน (24 ชม.) ต้องเตรียม wallet สำรองไว้ก่อน |
| ไม่มีเสียง | เช็ก output device ของ OS และ tab ไม่ถูก mute | reload หน้า แล้วกด START ใหม่ (เบราว์เซอร์ต้องการการคลิกก่อนเล่นเสียง) |
| โน้ตไม่ตรงเสียง | CALIBRATE ใหม่ | ปรับเองทีละ ±5 ms ในหน้า CALIBRATE จนหน้า Result ได้ค่าเฉลี่ยใกล้ 0 |
| เกมขึ้น PAUSED | กดปุ่มใดก็ได้เพื่อเล่นต่อ (เกิดเมื่อสลับหน้าต่างหรือ tab) | ถ้าเกิดซ้ำ มีโปรแกรมอื่นแย่ง focus ให้ปิดโปรแกรมนั้น |
| ภาพกระตุก | ปิด tab และโปรแกรมอื่น เสียบไฟ laptop | ลดความละเอียดจอ external หรือเล่นบนจอ laptop |
| หน้าขาว / โหลดไม่ขึ้น | reload แบบ hard (Ctrl+Shift+R) | รัน `just preview` ใหม่ ถ้ายังไม่ได้ ใช้ `just dev` |
| ไฟล์เพลงใช้ไม่ได้ | ข้อความ error จะบอกเหตุผล (สั้นกว่า 5 วิ, ยาวกว่า 10 นาที, เงียบ) ใช้ไฟล์อื่น | ใช้เพลงตัวอย่าง |

## ด่านสำรองที่ bundle ไว้ในเว็บ

- **เพลงตัวอย่าง** (ปุ่ม "ใช้เพลงตัวอย่าง") สังเคราะห์ในเบราว์เซอร์ ไม่ต้องมีไฟล์หรือเน็ต ใช้ได้เสมอ
- **ด่านจากไฟล์**: วาง `.mp3` ใน `web/public/fallback/` แล้วเพิ่มใน `manifest.json` **ต้องเป็นเพลงที่สร้างจาก ElevenLabs เท่านั้น** ห้ามใช้เพลงที่มีลิขสิทธิ์ของคนอื่น เพราะไฟล์จะถูกเปิดบนเวทีและอยู่ใน build ที่แจกได้

```json
{
  "levels": [
    { "title": "Neon Run", "audio": "neon-run.mp3" }
  ]
}
```

ชื่อไฟล์ใช้ได้เฉพาะตัวอักษรอังกฤษ ตัวเลข `-` `_` `.` หลัง build ใหม่ไฟล์จะถูก cache สำหรับ offline ด้วย และ beatmap จะสร้างในเบราว์เซอร์ตอนกดเลือก (ไม่ถึงครึ่งวินาที) ⏳ ตอนนี้ยังไม่มีไฟล์ในโฟลเดอร์นี้ ต้องรอมี ElevenLabs key (Phase 4) จึงจะสร้างเพลงมาใส่ได้ ระหว่างนี้ด่านสำรองมีแต่เพลงตัวอย่างที่สังเคราะห์เอง

## สร้าง SCORE_SIGNER

SCORE_SIGNER คือ key ที่ server ใช้เซ็นรับรองคะแนน ต้องเป็น key แยกจาก key ที่ใช้ deploy และต้องตั้ง **ก่อน** `just deploy` เพราะ vault จำ address นี้ไว้ตอน deploy

1. รัน `cast wallet new` ในเครื่องตัวเอง จะได้ `Address` และ `Private key`
2. ใส่ private key ใน `.env` บรรทัด `SCORE_SIGNER_PRIVATE_KEY=` (อย่า commit อย่าวางในแชตหรือ screenshot)
3. จด address ไว้ wallet นี้ไม่ต้องมี tKUB เพราะเซ็นนอก chain อย่างเดียว
4. รัน `just deploy` แล้วนำ 3 address ที่พิมพ์ออกมาใส่ `.env` (`MOCK_USDT_ADDRESS`, `LEVEL_NFT_ADDRESS`, `ARCADE_VAULT_ADDRESS`)
5. ตรวจว่าตรงกัน: `cast call <ARCADE_VAULT_ADDRESS> "scoreSigner()(address)" --rpc-url https://rpc-testnet.bitkubchain.io` ต้องได้ address จากข้อ 1 และตอนเปิด `just preview` server จะพิมพ์ `score signer 0x…` ค่าเดียวกัน
6. ถ้า key หลุดหรือต้องเปลี่ยน: สร้างใหม่ตามข้อ 1–2 แล้วให้ wallet ที่ deploy เรียก `cast send <ARCADE_VAULT_ADDRESS> "setScoreSigner(address)" <address ใหม่> --legacy` ลายเซ็นจาก key เก่าจะใช้ไม่ได้ทันที

ค่าที่ตั้งได้ตอน deploy เท่านั้น (เปลี่ยนทีหลังต้อง deploy vault ใหม่): `PLAY_FEE` (default 1 USDT) และ `MIN_ROUND_DURATION` (default 60 วินาที สำหรับ demo)

## ข้อจำกัดที่รู้อยู่
- ผู้เล่นที่ใช้ wallet จริงจะเห็นหน้าต่างเซ็นข้อความหนึ่งครั้งก่อนส่งคะแนน (ยืนยันว่าเป็นเจ้าของรอบนั้น ไม่เสีย gas) guest ไม่เห็นอะไรเพิ่ม
- ตัวเลข touch latency ยังไม่มีจากเครื่องจริง: เปิดโหมด debug แล้วดู "input delay" กับ "clock step" บนมือถือที่จะใช้ ถ้า touch ช้ากว่าคีย์บอร์ดชัดเจนให้เปิด "นาฬิกาละเอียด" แล้ว calibrate ใหม่
- เสียงและคำพากย์ AI ยังเป็น MOCK_AI: ห้ามตั้ง `MOCK_AI=1` บนเวที (เพลงเป็นเสียงสังเคราะห์ทดสอบ)


- ยังไม่มีคนจริงทดสอบเล่น ค่า timing ทั้งหมดมาจากการทดสอบอัตโนมัติ
- WebGPU ยังไม่เคยรันจริง (เครื่องทดสอบไม่มี GPU adapter) มีแต่ WebGL ที่ทดสอบแล้ว
- เวลาของการกดปุ่มอ่านจากนาฬิกาเสียง ซึ่งขยับเป็นขั้น บน Windows บางเครื่องขั้นละ 10 ms ดูค่า `clock step` ใน debug ตัวเลือก "นาฬิกาละเอียด" มี unit test แต่ยังไม่เคยทดสอบกับอุปกรณ์เสียงจริง
- บน KUB testnet ทดสอบแล้วเฉพาะ: deploy, อ่านค่า contract, faucet ของ MockUSDT และ relayer ตั้งค่า guest หนึ่งครั้ง ยังไม่เคย mint ด่าน, จ่ายเพื่อเล่น, ส่งคะแนน, ปิดรอบ หรือรับรางวัลบน testnet และยังไม่เคยใช้ wallet จริง (MetaMask)
- server ตรวจจับ AUTO PLAY ได้ แต่บอตที่ใส่ความคลาดเคลื่อนแบบคนยังผ่านได้
- service worker ทำงานเฉพาะ build จริง (`just preview`) ไม่ทำงานใน `just dev`
- ตอน offline เล่นได้เฉพาะเพลงตัวอย่างและด่านสำรอง ส่วน mint / pay / leaderboard ต้องมีเน็ตและ server
