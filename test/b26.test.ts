// B26: "ยืม ..." ในแชท + สลิป ↔ บัญชียืมสะสม · สลิปหนึ่งใบไม่นับซ้ำ
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseMessage } from '../src/domain/parse.js'
import { A_ID, B_ID } from './helpers/app.ts'
import { A_TO_B, B_TO_A, button, debtSetup, iso, str } from './helpers/debt.ts'

test('parser: ยืม + จำนวน + หมายเหตุ (หน้า/หลัง) · ไม่ใช่เงินหรือคำถาม = เงียบ ไม่ตกไปเป็นค่าใช้จ่าย', () => {
  const b = (amount: number, note: string | null = null) => ({ kind: 'borrow', amount, note })
  const cases: [string, unknown][] = [
    ['ยืม 500 ค่ายา', b(50000, 'ค่ายา')], ['ยืม ค่ายา 500', b(50000, 'ค่ายา')], ['ยืม 500', b(50000)], ['ยืม500', b(50000)],
    ['ยืมเงิน 1,250.50 ค่าเทอม', b(125050, 'ค่าเทอม')], ['ยืมตัง 300 บาท', b(30000)], ['ยืม 300 บาท ค่ารถ', b(30000, 'ค่ารถ')], ['ยืม ฿80 น้ำ', b(8000, 'น้ำ')],
    ['ขอยืม 500', b(50000)], ['ขอยืมเงิน 500 ค่ายา', b(50000, 'ค่ายา')], ['ยืมหน่อย 500', b(50000)], ['ยืมค่ายา 500', b(50000, 'ค่ายา')], ['ขอยืม 500 ได้ไหม', null], ['ขอยืม', null],
    ['ยืม 2 ตัว', null], ['ยืม 500 ได้ไหม', null], ['ยืม 3 วัน', null], ['ยืม 0', null], ['ยืมร่มหน่อย', null], ['ยืมเสื้อ 2 ตัว', null], ['ยืมหน่อย', null], ['ยืม 555', null],
  ]
  for (const [t, want] of cases) assert.deepEqual(parseMessage(t), want, t)
  assert.deepEqual(parseMessage('ยืม'), { kind: 'command', command: 'debt' })
  assert.equal((parseMessage('ให้ยืมหนังสือ 200') as any)?.kind !== 'borrow', true)
})

test('แชท: ใครพิมพ์ก็นับเป็นผู้ยืมยืมเพิ่ม · ไม่เข้ายอดหารกัน · ปุ่ม "ไม่ใช่" · "ยกเลิก" · "ยืม" = สถานะ', async () => {
  const t = await debtSetup()
  let out = await t.say(A_ID, 'ยืม 500 ค่ายา')
  assert.match(str(out), /ยืมเพิ่ม ฿500 · ค่ายา/)
  assert.match(str(out), /เอ ให้ บี ยืม · คงเหลือ ฿7,300/)
  assert.equal(t.net(), 0)
  await t.tap(B_ID, button(out, 'ไม่ใช่ ลบรายการนี้'))
  assert.equal(t.bal(), 680000)
  await t.say(B_ID, 'ยืม 200')
  await t.say(B_ID, 'ยกเลิก')
  assert.equal(t.bal(), 680000)
  out = await t.say(B_ID, 'ยืม')
  assert.match(str(out), /คงเหลือ ฿6,800/)
})

test('ยังไม่เปิดบัญชี → บอกว่ายังไม่ได้จด ไม่กลายเป็นค่าใช้จ่าย', async () => {
  const t = await debtSetup({ active: false })
  assert.match(str(await t.say(B_ID, 'ยืม ค่ายา 500')), /ยังไม่ได้จด/)
  assert.equal(t.net(), 0)
  assert.equal(t.repo.debtsOf(t.couple.id).length, 0)
})

test('ผู้ยืมโอนให้ผู้ให้ยืม: หักจากยอดรวมทันที · แก้เป็นเคลียร์ยอดแล้วย้ายกลับ · ไม่นับซ้ำ', async () => {
  const t = await debtSetup()
  const paid = t.clock.t - 26 * 3600_000 // ส่งช้าเกิน 24 ชม. ก็ไม่ถามสลิปเก่า
  let out = await t.slip(B_ID, { amount: 3000, ...B_TO_A, datetime: iso(paid) })
  assert.match(str(out), /คืนบัญชียืมสะสมแล้ว/)
  assert.match(str(out), /คงเหลือ ฿3,800/)
  assert.equal(t.live()[0].occurred_at, iso(paid))
  assert.equal(t.net(), 0)
  out = await t.tap(A_ID, button(await t.tap(A_ID, button(out, 'ลงผิด? แก้ไข')), 'เคลียร์ยอดหารกัน'))
  assert.deepEqual([t.bal(), t.net()], [680000, -300000])
  assert.equal(t.lastSlip().ignored, 0, 'เคลียร์ยอดแล้วต้องไม่ค้างใน "สลิปที่ไม่นับ"')
  out = await t.tap(A_ID, button(out, 'คืนบัญชียืมสะสม'))
  assert.deepEqual([t.bal(), t.net(), t.lastSlip().ignored], [380000, 0, 0])
  assert.equal(t.live().length, 1)
  await t.tap(A_ID, button(await t.tap(A_ID, button(out, 'ลงผิด? แก้ไข')), 'ไม่นับสลิปนี้'))
  assert.deepEqual([t.bal(), t.net(), t.lastSlip().ignored], [680000, 0, 1])
})

test('ตรงยอดหารกันที่ค้าง → เคลียร์ยอดชนะ · มีปุ่มย้ายเป็นคืนเงินยืม', async () => {
  const t = await debtSetup()
  await t.say(A_ID, 'กาแฟ 90')
  const out = await t.slip(B_ID, { amount: 45, ...B_TO_A })
  assert.deepEqual([t.net(), t.bal()], [0, 680000])
  await t.tap(B_ID, button(out, 'คืนบัญชียืมสะสม'))
  assert.deepEqual([t.net(), t.bal()], [4500, 675500])
})

test('คืนเกินยอดคงเหลือ → ถาม ยังไม่นับ · เลือกแล้วจึงหัก', async () => {
  const t = await debtSetup({ opening: 100000 })
  const out = await t.slip(B_ID, { amount: 1500, ...B_TO_A })
  assert.match(str(out), /นับเป็นอะไร/)
  assert.match(str(out), /บัญชียืมสะสม: คงเหลือ ฿1,000/)
  assert.deepEqual([t.bal(), t.net(), t.lastSlip().ignored], [100000, 0, 1])
  assert.match(str(await t.tap(B_ID, button(out, 'คืนบัญชียืมสะสม'))), /คืนเกิน ฿500/)
  assert.equal(t.bal(), -50000)
})

test('ผู้ให้ยืมโอนให้ผู้ยืม → ยืมเพิ่ม · ตรงยอดหารกันที่ผู้ให้ยืมค้าง → เคลียร์ยอด', async () => {
  const t = await debtSetup()
  const out = await t.slip(B_ID, { amount: 1000, ...A_TO_B }) // บี เป็นคนส่งรูป ทิศดูจากสลิป
  assert.match(str(out), /ยืมเพิ่ม ฿1,000/)
  assert.equal(t.bal(), 780000)
  await t.say(B_ID, 'ข้าว 100') // เอ ค้าง บี 50
  await t.slip(A_ID, { amount: 50, ...A_TO_B })
  assert.deepEqual([t.net(), t.bal()], [0, 780000])
})

test('มีหนี้ผ่อนด้วย: ตรงค่างวด = ค่าผ่อน · ไม่ตรงอะไร = ถาม พร้อมปุ่มคืนเงินยืม · ย้ายข้ามกันไม่นับซ้ำ', async () => {
  const t = await debtSetup({ loan: true })
  const pays = () => t.repo.loanPayments(t.repo.activeLoan(t.couple.id)!.id).length
  await t.slip(B_ID, { amount: 2100, ...B_TO_A })
  assert.deepEqual([pays(), t.bal()], [1, 680000])
  const out = await t.slip(B_ID, { amount: 999, ...B_TO_A })
  assert.deepEqual([pays(), t.bal()], [1, 680000], 'ระหว่างถามไม่นับ')
  await t.tap(B_ID, button(out, 'คืนบัญชียืมสะสม'))
  assert.deepEqual([pays(), t.bal(), t.lastSlip().rule], [1, 580100, 'partner'])
  await t.tap(B_ID, `fix:${t.lastSlip().id}:loan`)
  assert.deepEqual([pays(), t.bal(), t.net()], [2, 680000, 0])
})

test('สลิปร้านที่ผู้ให้ยืมจ่าย: ปุ่ม "ลงบัญชียืม" ย้ายทั้งก้อน · กลับมาหารได้ · สลิปของผู้ยืมไม่มีปุ่ม', async () => {
  const t = await debtSetup()
  const shop = { amount: 640, sender_name: 'นาย เอ ส.', receiver_name: 'ร้านยาตัวอย่าง', merchant: 'ร้านยาตัวอย่าง' }
  let out = await t.slip(A_ID, shop)
  assert.equal(t.net(), 32000)
  out = await t.tap(A_ID, button(out, 'ลงบัญชียืมสะสม'))
  assert.match(str(out), /ร้านยาตัวอย่าง/)
  assert.deepEqual([t.net(), t.bal()], [0, 744000])
  await t.tap(A_ID, button(await t.tap(A_ID, button(out, 'ลงผิด? แก้ไข')), 'หารกัน (ค่าใช้จ่าย)'))
  assert.deepEqual([t.net(), t.bal()], [32000, 680000])
  out = await t.slip(B_ID, { ...shop, amount: 100, sender_name: 'นาย บี ส.' })
  assert.doesNotMatch(str(out), /ลงบัญชียืม/)
  const id = t.lastSlip().id
  assert.match(str(await t.tap(B_ID, `fix:${id}:debt`)), /เฉพาะสลิปที่ผู้ให้ยืม/)
  assert.equal(t.bal(), 680000)
})

test('ในแอป: ย้ายเคลียร์ยอด → บัญชียืม · ลบรายการจากสลิป → สลิปกลับไป "ไม่นับ" · บัญชีปิดแล้วสลิปถูกล็อก', async () => {
  const t = await debtSetup()
  await t.say(A_ID, 'กาแฟ 90')
  await t.slip(B_ID, { amount: 45, ...B_TO_A })
  const id = t.lastSlip().id
  await t.api(async (call) => {
    assert.equal((await call(A_ID, 'POST', `/api/slips/${id}/debt`)).status, 200)
    assert.equal(t.bal(), 675500)
    assert.equal((await call(A_ID, 'POST', `/api/slips/${id}/debt`)).status, 409, 'ซ้ำ')
    await call(A_ID, 'DELETE', `/api/debts/${t.debt().id}/entries/${t.live()[0].id}`)
    assert.deepEqual([t.bal(), t.lastSlip().ignored], [680000, 1])
    await call(A_ID, 'POST', `/api/slips/${id}/debt`)
    await call(A_ID, 'POST', `/api/debts/${t.debt().id}/close`)
  })
  await t.tap(B_ID, `fix:${id}:settle`)
  assert.equal(t.bal(), 675500, 'ประวัติของบัญชีที่ปิดไม่เปลี่ยน')
  assert.equal(t.net(), 4500)
})
