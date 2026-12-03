# Hosting: ตัวเลือกสำหรับวันงาน

สำรวจ 2 ธ.ค. 2026 · ยังไม่ได้สมัครหรือ deploy อะไร · ราคาเป็น USD จากหน้าเว็บทางการของ Tencent Cloud ณ วันที่สำรวจ ตรวจใน console อีกครั้งก่อนจ่าย

## สิ่งที่ต้อง host

process เดียว: `beatmint-server` เสิร์ฟทั้ง API และหน้าเว็บ (`WEB_DIR`) ที่ port 8787 แบบ HTTP เก็บไฟล์ใน `DATA_DIR` ต้องมี HTTPS ข้างหน้า และต้องออกอินเทอร์เน็ตไปหา KUB RPC, ElevenLabs และ Anthropic ได้ ใช้ RAM น้อย งานหนักสุดคือส่งไฟล์เพลงให้ 50 เครื่องพร้อมกัน

เตรียมไว้แล้ว: `just build-release` (binary + `web/dist`) และ `Dockerfile` (**ยังไม่ได้ลอง build**: Docker ใช้ไม่ได้ใน WSL เครื่องนี้ ต้องเปิด WSL integration ใน Docker Desktop หรือ build บนเครื่องปลายทาง)

## เปรียบเทียบ

| ตัวเลือก | ราคาโดยประมาณ | ขั้นตอน | เวลาที่ใช้ (ผมประมาณ) | ความเสี่ยง |
|---|---|---|---|---|
| **A. โน้ตบุ๊ก + Cloudflare quick tunnel** (`just tunnel`) | ฟรี | รันคำสั่งเดียว | พร้อมแล้ว | URL สุ่มและเปลี่ยนทุกครั้ง · ไม่รับประกัน uptime · เอกสารระบุว่าไม่รองรับ SSE (วันนี้ยังทำงาน) · จำกัด 200 request พร้อมกัน · สร้าง tunnel ถี่แล้วโดน 429 · ความเร็วขึ้นกับเน็ตขาออกของสถานที่ (วัดได้ 10 เครื่องโหลดเพลง 14–16 วินาที) · โน้ตบุ๊กดับคือจบ |
| **B. โน้ตบุ๊ก + Cloudflare Tunnel แบบมีบัญชี** | ฟรี + ค่าโดเมน | สมัคร Cloudflare, ย้าย DNS ของโดเมนมา, สร้าง tunnel, ชี้ไป `localhost:8787` | 1–2 ชม. (รอ DNS) | URL คงที่และไม่มีข้อจำกัดของ quick tunnel แต่ยังพึ่งเน็ตสถานที่และโน้ตบุ๊กเหมือน A · ต้องมีโดเมน |
| **C. Tencent Cloud Lighthouse, Singapore** | Starter 2 vCPU / 2 GB / 40 GB: **$4.20/เดือน** (20 Mbps, 512 GB/เดือน) · Razor Speed 2 vCPU / 2 GB: **$5.60/เดือน** (200 Mbps, ไม่จำกัดปริมาณ) · ลูกค้าใหม่มีโปร Starter $10.08/ปี | สมัครบัญชี + ผูกบัตร → สร้าง instance (image Docker) → เปิด port 80/443 → `docker build` + `docker run` พร้อม `.env` → Caddy ออกใบรับรอง HTTPS ให้โดเมน | 2–3 ชม. ครั้งแรก | ต้องมีโดเมนสำหรับ HTTPS · การยืนยันบัญชีอาจใช้เวลา · private key (score signer, relayer) ต้องอยู่บน server · Dockerfile ยังไม่เคย build · bandwidth เป็นค่าสูงสุด ไม่ใช่ค่ารับประกัน · เปลี่ยน region ภายหลังไม่ได้ |
| **D. Lighthouse เป็นหลัก + A เป็นแผนสำรอง** | เท่ากับ C | C แล้วซ้อม `just tunnel` ไว้ด้วย | เท่ากับ C | ถ้า server มีปัญหา สลับมาโน้ตบุ๊กได้ แต่ด่านที่ mint ไว้ชี้ไป URL ของ server (ต้องคัดลอก `DATA_DIR` มาด้วย) |

### หมายเหตุ Lighthouse
- **Bangkok**: มีในรายชื่อ zone (Bangkok Zone 1, 2) แต่ไม่มีในตารางราคา จึงไม่รู้ราคาและแพ็กเกจจนกว่าจะดูใน console Singapore มีราคาชัดเจน
- **เกินโควตา**: Starter คิดเงินเพิ่ม $0.081/GB ที่ Singapore ไม่ปิดเครื่อง งานนี้ใช้ไม่ถึง (50 คน × เพลง ~1.5 MB × หลายรอบ ยังไม่ถึง 1 GB)
- **20 Mbps พอไหม**: 50 เครื่องโหลดเพลง 1.4 MB พร้อมกัน = 70 MB ใช้ราว 28 วินาทีที่ 20 Mbps และราว 3 วินาทีที่ 200 Mbps (คำนวณ ไม่ได้วัด) เทียบกับโน้ตบุ๊กผ่าน tunnel ที่ประมาณ 70–80 วินาที ส่วนต่าง $1.40/เดือน Razor Speed คุ้มกว่า
- **ICP**: หน้าที่อ่านไม่ได้ระบุเรื่อง ICP สำหรับ region นอกจีนแผ่นดินใหญ่ ข้อกำหนด ICP ที่พบผูกกับ server ในจีนแผ่นดินใหญ่
- **ไม่มีโดเมน**: ออกใบรับรองไม่ได้ ทางเลี่ยงคือรัน `cloudflared` quick tunnel บน server (ได้ uplink เร็ว แต่กลับไปมีข้อจำกัดของ quick tunnel)
- **บริการอื่นของ Tencent**: EdgeOne Pages (ฟรี) host ได้เฉพาะหน้าเว็บ static กับ function สั้นๆ รัน server Rust ที่ต้องเก็บไฟล์และถือ key ไม่ได้ จึงไม่ได้ช่วยลดงาน

## เลือกแล้ว: D (3 ธ.ค. 2026)

ขั้นตอนอยู่ใน `docs/DEPLOY_TENCENT.md` ใช้ `just deploy-server` ส่ง binary กับหน้าเว็บขึ้น server โดยตรง ไม่ต้องมี Docker ทั้งสองฝั่ง `Dockerfile` ยังเก็บไว้เป็นทางเลือก

## คำแนะนำ

ถ้ามีโดเมนหรือยอมซื้อ: **D** ด้วย Lighthouse Razor Speed 2 GB ที่ Singapore ($5.60/เดือน) เพราะคอขวดที่วัดได้จริงคือเน็ตขาออกของโน้ตบุ๊ก และ URL คงที่ทำให้ mint ด่านล่วงหน้าได้

ถ้าไม่อยากมีโดเมนและไม่อยากดูแล server: **A** ใช้ได้ แต่ต้องซ้อมบนเน็ตของสถานที่จริง, mint ด่านหลังเปิด tunnel แล้วเท่านั้น และเตรียม hotspot สำรอง

## ที่มา
- https://www.tencentcloud.com/document/product/1103/47794 (ราคาแพ็กเกจ, ค่าเกินโควตา)
- https://www.tencentcloud.com/document/product/1103/41266 (region และ zone)
- https://www.tencentcloud.com/document/product/1103/41403 (การคิดเงินเมื่อเกินโควตา)
- https://www.tencentcloud.com/products/lighthouse และ https://www.tencentcloud.com/act/pro/lighthouse (โปรโมชัน)
- https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/ (ข้อจำกัด quick tunnel)
- https://pages.edgeone.ai/document/limits-and-quotas (EdgeOne Pages)
