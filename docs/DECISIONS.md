# BeatMint — บันทึกการตัดสินใจ

เรื่องที่เลือกแล้วว่าทำหรือไม่ทำ พร้อมเหตุผล เพื่อไม่ต้องถกซ้ำ เรียงจากใหม่ไปเก่า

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
