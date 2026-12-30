// B27: การ์ดติดตามหนี้รายเดือน · หลัง 09:00 ของวันสรุป · idempotent · push ล้มส่งรอบหน้า · ไม่ส่งย้อน
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runJobs } from '../src/jobs/summary.ts'
import { runDebtReminders } from '../src/jobs/debtReminders.ts'
import { A_ID, B_ID } from './helpers/app.ts'
import { at, button, debtSetup, str } from './helpers/debt.ts'

async function setup(opening = 680000) {
  const t = await debtSetup({ now: at('2026-09-29'), opening })
  const run = async (day: string, hm = '10:00') => {
    t.clock.t = at(day, hm)
    await runDebtReminders(t.ctx)
    return t.line.take().filter((o) => o.kind === 'push')
  }
  const add = (kind: 'borrow' | 'repay', amount: number, day: string) => t.repo.addDebtEntry({ debtId: t.debt().id, kind, amount, occurredAt: new Date(at(day, '08:00')).toISOString(), createdBy: t.a.id, createdAt: new Date(at(day)).toISOString() })
  return { ...t, run, add }
}

test('ส่งหลัง 09:00 ของวันสรุป ครั้งเดียว · ยกมา/ยืม/คืน/คงเหลือ/เป้า · เดือนต่อเดือนต่อกันพอดี', async () => {
  const t = await setup()
  t.repo.updateDebt(t.debt().id, { target_satang: 200000 }, t.a.id)
  t.add('borrow', 50000, '2026-09-30')
  assert.equal((await t.run('2026-09-30')).length, 0)
  t.add('repay', 100000, '2026-10-01') // เช้าวันสรุปก่อนการ์ดออก = ของรอบถัดไป แต่บอกยอดตอนนี้
  assert.equal((await t.run('2026-10-01', '08:59')).length, 0)
  const out = await t.run('2026-10-01', '09:00')
  assert.equal(out.length, 1)
  const card = str(out[0].messages)
  assert.match(card, /1 ก\.ย\. – 30 ก\.ย\./)
  for (const s of ['฿6,800', '+฿500 (1 รายการ)', '−฿0 (0 ครั้ง)', '฿7,300', 'ตอนนี้คงเหลือ ฿6,300', 'เป้าเดือนนี้ ฿2,000 · อีกประมาณ 4 เดือนหมด']) assert.ok(card.includes(s), s)
  assert.equal((await t.run('2026-10-01', '09:10')).length, 0, 'รันซ้ำไม่ส่งซ้ำ')
  const nov = str(await t.run('2026-11-02')) // เครื่องหลับวันที่ 1 → ส่งเมื่อตื่น
  assert.match(nov, /1 ต\.ค\. – 31 ต\.ค\./)
  for (const s of ['฿7,300', '−฿1,000 (1 ครั้ง)', '฿6,300']) assert.ok(nov.includes(s), s)
})

test('push ล้ม → รอบหน้าส่งได้', async () => {
  const t = await setup()
  const push = t.line.push.bind(t.line)
  t.line.push = async () => { throw new Error('LINE 500') }
  await t.run('2026-10-01')
  t.line.push = push
  assert.equal((await t.run('2026-10-01', '10:10')).length, 1)
})

test('ยอด 0 และไม่มีรายการในรอบ = ไม่ส่ง · คืนหมดในรอบ = ส่งปิดท้ายหนึ่งครั้ง', async () => {
  const t = await setup(0)
  assert.equal((await t.run('2026-10-01')).length, 0)
  t.add('borrow', 10000, '2026-10-05')
  t.add('repay', 10000, '2026-10-06')
  assert.equal((await t.run('2026-11-01')).length, 1)
  assert.equal((await t.run('2026-12-01')).length, 0)
})

test('ปิดการ์ด/เปลี่ยนวัน/เปิดใหม่ ไม่ส่งย้อนหลัง · แจ้งกลุ่มเมื่อเปลี่ยน · ส่งในรอบ job:summary', async () => {
  const t = await setup()
  const patch = (who: string, body: unknown) => t.api(async (call) => assert.equal((await call(who, 'PATCH', `/api/debts/${t.debt().id}`, body)).status, 200))
  await patch(A_ID, { remind: false })
  assert.match(str(t.line.take()), /เอตั้งค่าบัญชียืม: ปิดการ์ดสรุปรายเดือน/)
  assert.equal((await t.run('2026-10-01')).length, 0)
  t.clock.t = at('2026-10-20')
  await patch(B_ID, { remind: true })
  t.line.take()
  assert.equal((await t.run('2026-10-20')).length, 0, 'เปิดใหม่ไม่ส่งรอบที่ผ่านไปแล้ว')
  await patch(B_ID, { remind_day: 10 })
  t.line.take()
  assert.equal((await t.run('2026-10-20')).length, 0, 'เปลี่ยนวันไม่ส่งย้อน')
  await patch(B_ID, { remind_day: 25 })
  t.line.take()
  t.clock.t = at('2026-10-25', '09:30')
  const r = await runJobs(t.ctx)
  assert.equal(r.debts?.sent, 1)
})

test('เปิดบัญชีหลังวันสรุป (ยืนยันจริงในกลุ่ม) → ไม่ส่งย้อน เริ่มรอบถัดไป', async () => {
  const t = await debtSetup({ now: at('2026-10-05'), active: false })
  await t.api(async (call) => void (await call(A_ID, 'POST', '/api/debts', { lender: t.a.id, opening: 680000 })))
  await t.tap(B_ID, button(t.line.take(), 'ยืนยัน'))
  assert.equal((await runDebtReminders(t.ctx)).sent, 0)
  t.clock.t = at('2026-11-01')
  assert.equal((await runDebtReminders(t.ctx)).sent, 1)
})
