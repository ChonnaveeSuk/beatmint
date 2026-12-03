# Deploy ขึ้น Tencent Cloud Lighthouse (ตัวเลือก D)

เขียน 3 ธ.ค. 2026 · **ยังไม่เคยรันกับ server จริง**: `just deploy-server` ทดสอบแล้วเฉพาะโหมด dry run เพราะยังไม่มี server ขั้นตอนใน console ของ Tencent เขียนจากเอกสาร ไม่ได้กดเอง ชื่อเมนูอาจต่างไปเล็กน้อย

ผลลัพธ์: `https://<โดเมน>` เสิร์ฟทั้งหน้าเว็บและ API จาก server เดียว โน้ตบุ๊กกับ `just tunnel` เป็นแผนสำรอง

## สิ่งที่ต้องมี

- บัญชี Tencent Cloud (International) ที่ผูกวิธีจ่ายเงินแล้ว
- โดเมนที่แก้ DNS ได้ (จำเป็นสำหรับ HTTPS)
- SSH key บนเครื่องนี้ (`ssh-keygen -t ed25519` ถ้ายังไม่มี)
- contract บน testnet (คุณ deploy เอง) และ wallet ของ relayer ที่มี tKUB

## 1. สร้าง instance

| ค่า | เลือก | เหตุผล |
|---|---|---|
| Region | Singapore | ใกล้ไทยและมีราคาเผยแพร่ (เปลี่ยนภายหลังไม่ได้) |
| Image | ระบบปฏิบัติการ **Ubuntu 24.04** | binary ถูก build บนเครื่องนี้ (glibc 2.39) server ต้องมี glibc ไม่เก่ากว่า script จะตรวจให้ก่อนส่ง |
| Bundle | Razor Speed 2 vCPU / 2 GB ($5.60/เดือน, 200 Mbps) | คอขวดที่วัดได้คือความเร็วส่งไฟล์เพลงให้หลายเครื่องพร้อมกัน |
| Login | SSH key ของเครื่องนี้ | script ไม่ใช้รหัสผ่าน |

Firewall ของ instance: เปิด TCP **22, 80, 443** เท่านั้น อย่าเปิด 8787 (server ฟังที่ port นี้แบบ HTTP ธรรมดา ให้ Caddy เป็นทางเข้าเดียว)

## 2. ชี้โดเมน

เพิ่ม A record ของโดเมน (หรือ subdomain เช่น `play.example.com`) ไปที่ public IP ของ instance แล้วรอจน `getent hosts <โดเมน>` ตอบ IP นั้น Caddy จะออกใบรับรองไม่ได้ถ้า DNS ยังไม่ชี้

## 3. ใส่ค่าลับบน server (ทำเองครั้งเดียว)

```
ssh <user>@<ip>
sudo mkdir -p /etc/beatmint && sudo chmod 700 /etc/beatmint
sudo install -m 600 /dev/null /etc/beatmint/env
sudo nano /etc/beatmint/env
```

ใส่บรรทัดตาม `deploy/server.env.example`:
- `PUBLIC_BASE_URL=https://<โดเมน>` ต้องตรงกับโดเมนจริง ไม่อย่างนั้น server จะไม่ยอมให้ mint
- address ของ contract ทั้งสาม, `SCORE_SIGNER_PRIVATE_KEY`, `RELAYER_PRIVATE_KEY`, key ของ Anthropic และ ElevenLabs
- **ไม่ต้องใส่ `DEPLOYER_PRIVATE_KEY`** server ไม่ได้ใช้

`just deploy-server` ไม่ส่ง `.env` ของเครื่องนี้ขึ้นไป และไม่อ่านค่าในไฟล์นี้ (ตรวจแค่ว่ามีไฟล์)

## 4. Deploy

```
DEPLOY_DRY_RUN=1 DEPLOY_HOST=<user>@<ip> DEPLOY_DOMAIN=<โดเมน> just deploy-server   # ดูขั้นตอนก่อน ไม่เปลี่ยนอะไร
DEPLOY_HOST=<user>@<ip> DEPLOY_DOMAIN=<โดเมน> just deploy-server
```

ใส่ `DEPLOY_HOST` กับ `DEPLOY_DOMAIN` ไว้ใน `.env` ก็ได้ (ไม่ใช่ค่าลับ) สิ่งที่คำสั่งทำ:

1. build (`just build-release`)
2. ตรวจว่า login ด้วย key ได้, glibc และชนิด CPU เข้ากัน
3. ครั้งแรก: ติดตั้ง caddy, ffmpeg, rsync; สร้างผู้ใช้ `beatmint` และโฟลเดอร์ `/opt/beatmint`, `/var/lib/beatmint` (ข้อมูลด่าน), `/etc/beatmint`
4. หยุดพร้อมคำแนะนำถ้ายังไม่มี `/etc/beatmint/env`
5. ส่ง binary กับหน้าเว็บ ติดตั้ง systemd service และ Caddyfile แล้ว restart
6. เรียก `https://<โดเมน>/api/health` และบอกว่า mint ได้หรือถูกบล็อก

รันซ้ำได้ทุกครั้งที่แก้โค้ด ข้อมูลด่านใน `/var/lib/beatmint` ไม่ถูกแตะ

## 5. ตรวจหลัง deploy

- [ ] `https://<โดเมน>/api/config`: `publicBaseUrl` เป็นโดเมนจริง, `mintBlocked` เป็น `null`, `txType` เป็น `legacy`, มี `relayer`
- [ ] เปิด `https://<โดเมน>/#/host` บรรทัด relayer ไม่ขึ้นเตือน
- [ ] mint ด่านทดสอบหนึ่งด่าน แล้วทำตาม `docs/MOBILE_TEST.md` ด้วย URL นี้
- [ ] `just balances` บนเครื่องนี้: relayer มี tKUB พอ

ดู log บน server: `sudo journalctl -u beatmint -f` · restart: `sudo systemctl restart beatmint`

## แผนสำรองวันงาน

ถ้า server มีปัญหา: `just tunnel` บนโน้ตบุ๊ก (ต้องมี `.env` ครบ) ด่านที่ mint ไปแล้วยังอยู่บน chain แต่ไฟล์เพลงกับโน้ตอยู่ใน `/var/lib/beatmint/levels` บน server ให้สำรองลงโน้ตบุ๊กไว้ก่อนวันงาน:

```
rsync -az <user>@<ip>:/var/lib/beatmint/levels/ data/levels/
```

(ต้องให้ผู้ใช้ที่ login อ่านโฟลเดอร์นั้นได้ หรือใช้ `--rsync-path="sudo rsync"`)

## ความเสี่ยงที่ยังเปิดอยู่

- ทั้งขั้นตอนยังไม่เคยรันจริง ควรลองก่อนวันงานอย่างน้อยหนึ่งวัน
- private key ของ score signer กับ relayer อยู่บน server: ใช้ wallet แยกที่มีเงินเท่าที่จำเป็น
- ถ้า image ของ server มี glibc เก่ากว่า 2.39 script จะหยุดและบอก ทางออกคือเลือก Ubuntu 24.04 ขึ้นไป หรือใช้ `Dockerfile` (ยังไม่เคย build)
- ไม่มีโดเมน = ไม่มี HTTPS ด้วยวิธีนี้
