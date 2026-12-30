// B31: ข้อที่รีวิวเจอในบัญชียืมสะสม (B25–B28)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isDebtTalk } from '../src/domain/parse.js'
import { summarizeCouple } from '../src/jobs/summary.ts'
import { A_ID, B_ID } from './helpers/app.ts'
import { at, A_TO_B, B_TO_A, button, debtSetup, str } from './helpers/debt.ts'

/** สรุปคืนนี้ แล้วเช้าถัดมามีบิลใหม่ */
async function afterSummary(o: Parameters<typeof debtSetup>[0], payer: string) {
  const t = await debtSetup(o)
  await t.say(payer, 'ข้าว 900')
  t.clock.t = at('2026-09-29', '23:30')
  await summarizeCouple(t.ctx, t.repo.couple(t.couple.id)!, '2026-09-29')
  t.clock.t = at('2026-09-30', '09:00')
  await t.say(payer, 'กาแฟ 90')
  t.line.take()
  return t
}

test('โอนยอดตามการ์ดสรุป หลังมีบิลใหม่ → เคลียร์ยอด ไม่หักบัญชียืม (ทั้งสองทิศ)', async () => {
  const b = await afterSummary({}, A_ID)
  await b.slip(B_ID, { amount: 450, ...B_TO_A })
  assert.deepEqual([b.bal(), b.net(), b.repo.latestSummary(b.couple.id)!.settled], [680000, 4500, 1])
  const a = await afterSummary({}, B_ID)
  await a.slip(A_ID, { amount: 450, ...A_TO_B })
  assert.deepEqual([a.bal(), a.net()], [680000, -4500])
  // ยอดสดยังใช้ได้ และทิศกลับของการ์ดไม่นับเป็นเคลียร์ยอด
  const live = await afterSummary({}, A_ID)
  await live.slip(B_ID, { amount: 495, ...B_TO_A })
  assert.deepEqual([live.bal(), live.net()], [680000, 0])
  const rev = await afterSummary({}, A_ID)
  await rev.slip(A_ID, { amount: 450, ...A_TO_B })
  assert.equal(rev.bal(), 725000)
})

test('แก้บิลย้อนหลังหลังส่งการ์ด: โอนยอดใหม่หรือยอดบนการ์ดใบเก่า → เคลียร์ยอดทั้งคู่ ไม่หักบัญชียืม', async () => {
  for (const [pay, left] of [[900, 4500], [450, 49500]]) {
    const t = await afterSummary({}, A_ID)
    const e = t.repo.expensesByDay(t.couple.id, '2026-09-29')[0]
    t.repo.updateExpense(e.id, { mode: 'theirs' }, t.a.id, '2026-09-30')
    await t.slip(B_ID, { amount: pay, ...B_TO_A })
    assert.deepEqual([t.bal(), t.net()], [680000, left], String(pay))
  }
})

test('มีหนี้ผ่อนด้วย: ยอดการ์ดสรุป = เคลียร์ยอด · ค่างวด + ยอดการ์ดสรุป = แยกสองรายการ', async () => {
  const t = await afterSummary({ loan: true }, A_ID)
  await t.slip(B_ID, { amount: 450, ...B_TO_A })
  assert.deepEqual([t.bal(), t.net()], [680000, 4500])
  const u = await afterSummary({ loan: true }, A_ID)
  await u.slip(B_ID, { amount: 2550, ...B_TO_A })
  assert.deepEqual([u.bal(), u.net(), u.repo.loanPayments(u.repo.activeLoan(u.couple.id)!.id)[0].amount_satang], [680000, 4500, 210000])
})

test('แจ้งกลุ่มล้ม → แอปได้สำเร็จ ไม่ต้องกดซ้ำ', async () => {
  const t = await debtSetup()
  t.ctx.line.push = async () => { throw new Error('LINE 500') }
  const p = `/api/debts/${t.debt().id}`
  await t.api(async (call) => {
    const r = await call(A_ID, 'POST', `${p}/entries`, { kind: 'borrow', amount: 50000 })
    assert.equal(r.status, 201)
    assert.match(r.body.message, /แจ้งในกลุ่มไม่สำเร็จ/)
    assert.equal(t.bal(), 730000)
    assert.equal((await call(A_ID, 'PATCH', p, { remind_day: 5 })).status, 200)
    assert.equal((await call(A_ID, 'PATCH', p, {})).status, 400)
    assert.equal((await call(A_ID, 'POST', `${p}/entries`, { kind: 'borrow', amount: 100, date: '2026-02-31' })).status, 400)
    assert.equal((await call(A_ID, 'POST', `${p}/close`)).status, 200)
  })
})

test('คืนไม่มีสลิป: รวมที่รอยืนยันแล้วห้ามเกินยอด · ยืนยันหลังสลิปจริงเข้าแล้วไม่ทำยอดติดลบ', async () => {
  const t = await debtSetup({ opening: 100000 })
  const p = `/api/debts/${t.debt().id}/entries`
  await t.api(async (call) => {
    assert.equal((await call(B_ID, 'POST', p, { kind: 'repay', amount: 100000 })).status, 201)
    assert.equal((await call(B_ID, 'POST', p, { kind: 'repay', amount: 100000 })).status, 409)
    await t.slip(B_ID, { amount: 1000, ...B_TO_A })
    assert.equal(t.bal(), 0)
    const id = t.entries().find((e) => e.status === 'pending')!.id
    const r = await call(A_ID, 'POST', `${p}/${id}/confirm`)
    assert.equal(r.status, 409)
    assert.match(str(r.body), /อาจลงซ้ำ/)
    assert.equal(t.bal(), 0)
  })
})

test('บิลร้านที่แก้ยอด/การหารแล้ว ย้ายเข้าบัญชียืมแล้วย้ายกลับ → ได้ค่าที่แก้ไว้', async () => {
  const t = await debtSetup()
  await t.slip(A_ID, { amount: 640, sender_name: 'นาย เอ ส.', receiver_name: 'ร้านยาตัวอย่าง', merchant: 'ร้านยาตัวอย่าง' })
  const id = t.lastSlip().id
  const e = t.repo.recordOfSlip(id)!.row
  t.repo.updateExpense(e.id, { amount: 46000, mode: 'theirs', merchant: 'ยาแก้ไอ' }, t.a.id, '2026-09-29')
  const net = t.net()
  assert.equal(net, 46000)
  await t.tap(A_ID, `fix:${id}:debt`)
  assert.deepEqual([t.bal(), t.net()], [726000, 0])
  const menu = await t.tap(A_ID, `fix:${id}:change`)
  assert.match(str(menu), /฿460\.00 ตอนนี้นับเป็น/)
  await t.tap(A_ID, button(menu, 'หารกัน (ค่าใช้จ่าย)'))
  assert.deepEqual([t.bal(), t.net(), (t.repo.recordOfSlip(id)!.row as any).merchant], [680000, net, 'ยาแก้ไอ'])
})

test('พิมพ์เรื่องคืน/ให้ยืม ไม่กลายเป็นค่าใช้จ่าย เฉพาะตอนเปิดบัญชียืม', async () => {
  const names = ['เอ', 'บี']
  for (const s of ['คืน 500', 'คืนเงิน 500', 'คืนเงินยืม 500', 'ให้ยืม 500', 'บียืม 500', 'บี ยืม 500', 'บีคืน 500']) assert.equal(isDebtTalk(s, names), true, s)
  for (const s of ['ที่พัก 2 คืน 1200', 'คืนนี้กินหมูกระทะ 500', 'คืนสินค้า 500', 'บีเลี้ยง 500', 'กาแฟ 90', 'เอกสาร 50']) assert.equal(isDebtTalk(s, names), false, s)
  const t = await debtSetup()
  assert.match(str(await t.say(B_ID, 'คืน 500')), /ยังไม่ได้ลงรายการนี้/)
  assert.deepEqual([t.net(), t.bal()], [0, 680000])
  await t.say(A_ID, 'กาแฟ 90')
  assert.equal(t.net(), 4500)
  const off = await debtSetup({ active: false })
  await off.say(A_ID, 'คืน 500')
  assert.equal(off.net(), 25000, 'ไม่มีบัญชี = เหมือนเดิม')
})

test('คืนย้อนหลังก่อนวันที่ยืม ไม่จับคู่กับรายการนั้น', async () => {
  const t = await debtSetup()
  await t.say(B_ID, 'ยืม 500 ค่ายา')
  await t.api(async (call) => void (await call(A_ID, 'POST', `/api/debts/${t.debt().id}/entries`, { kind: 'repay', amount: 50000, date: '2026-09-10' })))
  assert.equal(t.entries().find((e) => e.kind === 'repay')!.pays_id, null)
})
