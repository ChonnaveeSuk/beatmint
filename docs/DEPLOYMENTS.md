# Contract ที่ deploy แล้ว

ชุดที่ `.env` ชี้อยู่มีคำว่า "ใช้อยู่" ชุดก่อนหน้าเก็บไว้เพื่ออ้างอิง รายละเอียดของทุก transaction อยู่ใน `contracts/broadcast/`

<!-- ชุดใหม่ถูกเพิ่มใต้บรรทัดนี้โดย just redeploy-fresh -->

## 2026-12-05 19:40 · chain 25925 · ใช้อยู่

| Contract | Address | Transaction ที่ deploy | Gas |
|---|---|---|---|
| MockUSDT | [`0x32db998a6c626B9236ee136fE144093D7e432CCA`](https://testnet.kubscan.com/address/0x32db998a6c626B9236ee136fE144093D7e432CCA) | [`0x91b6246221f902b8105e1df1803728bbc4d1c1774128877998cae6b8034748d7`](https://testnet.kubscan.com/tx/0x91b6246221f902b8105e1df1803728bbc4d1c1774128877998cae6b8034748d7) | 1,015,702 |
| LevelNFT | [`0x647A5B538BC727939cCca48dBF8f07f7b9FA4Ac3`](https://testnet.kubscan.com/address/0x647A5B538BC727939cCca48dBF8f07f7b9FA4Ac3) | [`0x70408994ed0319d26aca563fadd9126ee85172b5e91e62b7b180b16d92d84c41`](https://testnet.kubscan.com/tx/0x70408994ed0319d26aca563fadd9126ee85172b5e91e62b7b180b16d92d84c41) | 1,236,342 |
| ArcadeVault | [`0x47d79E3A7181146599E0aA9AC9913D68f8eC6355`](https://testnet.kubscan.com/address/0x47d79E3A7181146599E0aA9AC9913D68f8eC6355) | [`0x16daede6df188db3be81ef5758b806030c7cd0333011a3c6e54653bf6a063842`](https://testnet.kubscan.com/tx/0x16daede6df188db3be81ef5758b806030c7cd0333011a3c6e54653bf6a063842) | 2,164,116 |

ชุดนี้ใช้ทดสอบ: ด่าน #1 เป็นด่านทดสอบที่ token URI ชี้ `localhost` จะ deploy ชุดใหม่เมื่อมีโดเมนถาวร (`just redeploy-fresh confirm`)
