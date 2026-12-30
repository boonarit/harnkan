// B30: ปุ่มบอกว่าเงินไปลงที่ไหน · "ไม่นับ" เลือกใหม่ได้ · ส่งสลิปที่ไม่นับ/ลบแล้วซ้ำได้โดยไม่นับซ้ำ
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { normalize } from '../src/slip/vision.ts'
import { A_ID, B_ID, ev } from './helpers/app.ts'
import { SYNTHETIC_DIR } from './fixtures/make-slips.ts'
import { B_TO_A, button, debtSetup, iso, str } from './helpers/debt.ts'

const QR_PNG = readFileSync(join(SYNTHETIC_DIR, 'slip-settle.png'))

async function setup(ai: Record<string, unknown> = {}) {
  const t = await debtSetup({ loan: true, opening: 5000000 })
  t.repo.db.prepare("UPDATE loans SET title = 'มอเตอร์ไซค์'").run()
  t.ctx.slips = { read: async () => normalize({ type: 'transfer_slip', confidence: 0.99, datetime: iso(t.clock.t - 600_000), amount: 18000, ...B_TO_A, ...ai } as any) }
  const loanId = t.repo.activeLoan(t.couple.id)!.id
  let k = 0
  /** ส่งสลิปที่มี QR ใบเดิม */
  const same = async (who: string) => {
    t.line.contents.set(`qr${++k}`, QR_PNG)
    await t.send(ev.image(who, `qr${k}`))
    return t.line.take()
  }
  const pays = () => t.repo.loanPayments(loanId).filter((p) => p.status === 'active').length
  const slips = () => (t.repo.db.prepare('SELECT COUNT(*) AS n FROM slips').get() as any).n
  return { ...t, same, pays, slips }
}
const labels = (out: any[]) => out.flatMap((o) => o.messages).flatMap((m: any) => m.contents?.footer?.contents ?? []).map((b: any) => b.action.label)

test('เหตุการณ์จริง: 18,000 กดผิดเป็นผ่อน → ไม่นับ → เลือกคืนบัญชียืมสะสมจากการ์ดเดิมได้', async () => {
  const t = await setup()
  const ask = await t.same(B_ID)
  assert.deepEqual(labels(ask), ['เคลียร์ยอดหารกัน', 'ผ่อน: มอเตอร์ไซค์', 'คืนบัญชียืมสะสม', 'ไม่นับ'])
  assert.match(str(ask), /ผ่อน \\"มอเตอร์ไซค์\\": งวดนี้ ฿2,100.*บัญชียืมสะสม: คงเหลือ ฿50,000/)
  const wrong = await t.tap(B_ID, button(ask, 'ผ่อน: มอเตอร์ไซค์'))
  assert.match(str(wrong), /รายการผ่อน: มอเตอร์ไซค์/)
  assert.equal(t.pays(), 1)
  const change = await t.tap(A_ID, button(wrong, 'ลงผิด? แก้ไข'))
  assert.match(str(change), /ตอนนี้นับเป็น ผ่อน \\"มอเตอร์ไซค์/)
  assert.deepEqual(labels(change), ['เคลียร์ยอดหารกัน', 'คืนบัญชียืมสะสม', 'หารกัน (ค่าใช้จ่าย)', 'ไม่นับสลิปนี้'])
  assert.equal(t.pays(), 1, 'เปิดตัวเลือกแล้วยอดยังไม่เปลี่ยน')
  const off = await t.tap(A_ID, button(change, 'ไม่นับสลิปนี้'))
  assert.equal(t.pays(), 0)
  assert.deepEqual(labels(off), ['เคลียร์ยอดหารกัน', 'ผ่อน: มอเตอร์ไซค์', 'คืนบัญชียืมสะสม', 'หารกัน (ค่าใช้จ่าย)'])
  const done = await t.tap(A_ID, button(off, 'คืนบัญชียืมสะสม'))
  assert.match(str(done), /คืนบัญชียืมสะสมแล้ว/)
  assert.deepEqual(labels(done).slice(0, 1), ['ลงผิด? แก้ไข'])
  assert.deepEqual([t.bal(), t.pays(), t.net(), t.lastSlip().ignored], [3200000, 0, 0, 0])
})

test('ส่งใบเดิมซ้ำ: ไม่นับ/ลบออกแล้ว → ถามใหม่ · นับอยู่ → บอกว่าบันทึกแล้ว · สลิปแถวเดียวตลอด', async () => {
  const t = await setup()
  const ask = await t.same(B_ID)
  await t.tap(B_ID, button(ask, 'ไม่นับ'))
  let again = await t.same(A_ID)
  assert.match(str(again), /เคยส่งแล้ว แต่ยังไม่นับ/)
  t.repo.updateSlip(t.lastSlip().id, { ignored: 2 }) // กด "ลบ" ในแอป
  again = await t.same(B_ID)
  assert.equal(t.lastSlip().ignored, 1, 'กลับมาอยู่ในรายการสลิปที่ไม่นับ')
  await t.tap(B_ID, button(again, 'คืนบัญชียืมสะสม'))
  assert.equal(t.bal(), 3200000)
  const dup = await t.same(B_ID)
  assert.match(str(dup), /สลิปนี้บันทึกแล้วเมื่อ/)
  assert.deepEqual([t.bal(), t.live().length, t.slips()], [3200000, 1, 1])
})

test('ลบรายการที่มาจากสลิปแล้วส่งใบเดิม → เลือกใหม่ได้ · กดปุ่มเก่าซ้ำไม่นับซ้ำ', async () => {
  const t = await setup()
  const ask = await t.same(B_ID)
  await t.tap(B_ID, button(ask, 'คืนบัญชียืมสะสม'))
  await t.tap(B_ID, `debt:del:${t.live()[0].id}`)
  assert.equal(t.bal(), 5000000)
  const again = await t.same(B_ID)
  await t.tap(B_ID, button(again, 'ผ่อน: มอเตอร์ไซค์'))
  await t.tap(B_ID, button(ask, 'คืนบัญชียืมสะสม'))
  assert.deepEqual([t.bal(), t.pays(), t.live().length], [3200000, 0, 1])
})

test('ส่งซ้ำระหว่างรอคำตอบ → ถามคำถามเดิม ไม่ใช่ "บันทึกแล้ว"', async () => {
  const unsure = await setup({ confidence: 0.3 })
  await unsure.same(B_ID)
  assert.match(str(await unsure.same(B_ID)), /ไม่ค่อยแน่ใจ/)
  const old = await setup({ sender_name: 'นาย บี ส.', receiver_name: 'ร้านตัวอย่าง', merchant: 'ร้านตัวอย่าง', datetime: '2026-09-20T10:00:00+07:00' })
  await old.same(B_ID)
  assert.match(str(await old.same(B_ID)), /เก่ากว่า .*นับเป็นรายการวันนี้ไหม/)
  const blank = await setup({ amount: null })
  await blank.same(B_ID)
  assert.match(str(await blank.same(B_ID)), /พิมพ์ยอดที่ถูก/)
  assert.match(str(await blank.same(A_ID)), /รอบีพิมพ์ยอด/)
})

test('สลิปร้าน: "ไม่นับ" แล้วไม่มีปุ่มเคลียร์ยอด/ผ่อน · ผู้ให้ยืมจ่ายลงบัญชียืมได้', async () => {
  const shop = { amount: 640, receiver_name: 'ร้านยาตัวอย่าง', merchant: 'ร้านยาตัวอย่าง' }
  const a = await setup({ ...shop, sender_name: 'นาย เอ ส.' })
  await a.same(A_ID)
  assert.deepEqual(labels(await a.tap(A_ID, `fix:${a.lastSlip().id}:ignore`)), ['ลงบัญชียืมสะสม', 'หารกัน (ค่าใช้จ่าย)'])
  const b = await setup({ ...shop, sender_name: 'นาย บี ส.' })
  await b.same(B_ID)
  const off = await b.tap(B_ID, `fix:${b.lastSlip().id}:ignore`)
  assert.deepEqual(labels(off), ['หารกัน (ค่าใช้จ่าย)'])
  await b.tap(B_ID, button(off, 'หารกัน (ค่าใช้จ่าย)'))
  assert.equal(b.net(), -32000)
})

test('ป้ายปุ่มยาวไม่เกิน 20 ตัวอักษร แม้ชื่อรายการผ่อนยาว', async () => {
  const t = await setup()
  t.repo.db.prepare("UPDATE loans SET title = 'ค่ามอเตอร์ไซค์คันใหม่ปีนี้ของเรา'").run()
  for (const l of labels(await t.same(B_ID))) assert.ok(l.length <= 20, l)
})
