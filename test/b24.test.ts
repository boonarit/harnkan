// B24: เตือนค่างวดในกลุ่ม · D-1 / +2 / +7 หลัง 09:00 · idempotent · push ล้มส่งรอบหน้า · การ์ดเดียว · เลื่อน 7 วัน (ผู้ให้ยืม)
// เอ ให้ บี ยืม ฿12,000 ผ่อน 6 × ฿2,100 งวดแรก 5 ต.ค.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { handlers } from '../src/bot.ts'
import { handleEvent } from '../src/line/router.ts'
import { makeServer } from '../src/server.ts'
import { reminderCard, runLoanReminders } from '../src/jobs/loanReminders.ts'
import { runJobs } from '../src/jobs/summary.ts'
import { LocalAdapter } from '../public/app/data/adapter.js'
import { demoSeed } from '../demo/seed.js'
import { A_ID, B_ID, ev, listen, makeCtx } from './helpers/app.ts'

const at = (day: string, hm = '10:00') => Date.parse(`${day}T${hm}:00+07:00`)

async function setup() {
  const t = makeCtx({ now: at('2026-09-29') })
  const send = (e: any) => handleEvent(t.ctx, e, handlers)
  await send(ev.text(A_ID, 'หวัดดี'))
  await send(ev.text(B_ID, 'หวัดดี'))
  t.line.take()
  const couple = t.repo.allCouples()[0]
  const [a, b] = t.repo.members(couple.id)
  const loan = t.repo.createLoan({ coupleId: couple.id, lender: a.id, borrower: b.id, title: 'ยืมเงิน', principal: 1200000, installment: 210000, count: 6, firstDue: '2026-10-05', createdBy: a.id })
  t.repo.updateLoan(loan.id, { status: 'active', confirmed_at: new Date(t.clock.t).toISOString() }, b.id, 'confirm')
  /** รันรอบเตือนที่เวลา day hm แล้วคืนการ์ดที่ push */
  const run = async (day: string, hm = '10:00') => {
    t.clock.t = at(day, hm)
    await runLoanReminders(t.ctx)
    return t.line.take().filter((o) => o.kind === 'push')
  }
  const tap = async (who: string, data: string) => {
    await send(ev.postback(who, data))
    return JSON.stringify(t.line.take().map((o) => o.messages))
  }
  const rows = () => t.repo.db.prepare('SELECT due, kind FROM loan_reminders WHERE loan_id = ? ORDER BY id').all(loan.id).map((r) => ({ ...r })) as { due: string; kind: string }[]
  const pay = (amount: number, day: string) => t.repo.addLoanPayment({ loanId: loan.id, amount, paidAt: new Date(at(day)).toISOString(), source: 'manual', createdBy: a.id })
  return { ...t, send, couple, a, b, loan, run, tap, rows, pay }
}
const str = (x: unknown) => JSON.stringify(x)

test('D-1 ส่งหลัง 09:00 เท่านั้น · รันซ้ำไม่เตือนซ้ำ · การ์ดไม่มีชื่อ + ปุ่ม QR โอน / เลื่อนงวดนี้', async () => {
  const t = await setup()
  assert.equal((await t.run('2026-10-03')).length, 0, 'D-2 ยังไม่เตือน')
  assert.equal((await t.run('2026-10-04', '08:50')).length, 0, 'ก่อน 09:00 ไม่ส่ง')
  const out = await t.run('2026-10-04', '09:10')
  assert.equal(out.length, 1)
  const card = str(out[0].messages)
  assert.match(card, /งวด 1 ยังไม่มีสลิป · โอนแล้วส่งได้เลย/)
  assert.match(card, /฿2,100/)
  assert.match(card, /จ่ายแล้ว 0\/6 งวด/)
  assert.doesNotMatch(card, /เอ|บี/, 'ไม่ระบุชื่อ')
  assert.match(card, new RegExp(`loan:${t.loan.id}:snooze`))
  assert.deepEqual(t.rows(), [{ due: '2026-10-05', kind: 'pre' }])
  assert.equal((await t.run('2026-10-04', '09:20')).length, 0, 'รันซ้ำไม่ส่งซ้ำ')
  assert.equal((await t.run('2026-10-05')).length, 0, 'วันครบกำหนดไม่เตือน')
  const late = await t.run('2026-10-07')
  assert.equal(late.length, 1)
  assert.match(str(late[0].messages), /งวด 1 ยังไม่มีสลิป/)
  assert.equal((await t.run('2026-10-08')).length, 0)
  assert.equal((await t.run('2026-10-12')).length, 1, '+7')
  assert.deepEqual(t.rows().map((r) => r.kind), ['pre', 'late2', 'late7'])
})

test('D-1 ที่พลาด (เครื่องหลับ) ทิ้ง ไม่ส่งย้อน', async () => {
  const t = await setup()
  assert.equal((await t.run('2026-10-05')).length, 0)
  assert.equal((await t.run('2026-10-06')).length, 0)
  assert.equal((await t.run('2026-10-07')).length, 1)
  assert.deepEqual(t.rows(), [{ due: '2026-10-05', kind: 'late2' }])
})

test('push ล้ม → ไม่เขียนแถว · รอบหน้าส่งได้', async () => {
  const t = await setup()
  const push = t.line.push.bind(t.line)
  t.line.push = async () => { throw new Error('LINE 500') }
  await t.run('2026-10-04')
  assert.deepEqual(t.rows(), [])
  t.line.push = push
  assert.equal((await t.run('2026-10-04', '10:10')).length, 1)
  assert.equal(t.rows().length, 1)
})

test('จ่ายล่วงหน้าครบแล้วไม่เตือน · partial เตือนยอดที่เหลือ', async () => {
  const t = await setup()
  t.pay(210000, '2026-10-01')
  assert.equal((await t.run('2026-10-04')).length, 0, 'งวด 1 จ่ายแล้ว')
  t.pay(100000, '2026-10-20')
  const out = await t.run('2026-11-04')
  assert.equal(out.length, 1)
  const card = str(out[0].messages)
  assert.match(card, /งวด 2 ยังไม่มีสลิป/)
  assert.match(card, /฿1,100/)
  assert.match(card, /ขาดอีก ฿1,100/)
})

test('ค้าง 2 งวด → การ์ดเดียวรวมยอด', async () => {
  const t = await setup()
  const out = await t.run('2026-11-07')
  assert.equal(out.length, 1)
  const card = str(out[0].messages)
  assert.match(card, /งวด 1–2 ยังไม่มีสลิป/)
  assert.match(card, /฿4,200/)
  assert.equal((await t.run('2026-11-07', '10:10')).length, 0)
})

test('งวดเก่าค้างอยู่ (เตือน +7 ไปแล้ว) + งวดใหม่ถึง D-1 → การ์ดเดียวรวมทั้งสองงวด', async () => {
  const t = await setup()
  assert.equal((await t.run('2026-10-12')).length, 1)
  const out = await t.run('2026-11-04')
  assert.equal(out.length, 1)
  const card = str(out[0].messages)
  assert.match(card, /งวด 1–2 ยังไม่มีสลิป/)
  assert.match(card, /฿4,200/)
})

test('เลื่อนงวดนี้: ผู้ผ่อนกดไม่ได้ · ผู้ให้ยืมกดแล้วไม่เตือน 7 วัน · ปิดเตือนต่อหนี้ได้', async () => {
  const t = await setup()
  assert.equal((await t.run('2026-10-04')).length, 1)
  const no = await t.tap(B_ID, `loan:${t.loan.id}:snooze`)
  assert.match(no, /ผู้ให้ยืมเท่านั้น/)
  assert.equal(t.repo.loan(t.loan.id)!.snooze_until, null)
  const ok = await t.tap(A_ID, `loan:${t.loan.id}:snooze`)
  assert.match(ok, /เลื่อนเตือน/)
  assert.equal(t.repo.loan(t.loan.id)!.snooze_until, '2026-10-11')
  assert.equal((await t.run('2026-10-07')).length, 0, '+2 อยู่ในช่วงเลื่อน')
  assert.equal((await t.run('2026-10-10')).length, 0)
  assert.equal((await t.run('2026-10-12')).length, 1, 'ครบ 7 วันแล้วเตือน +7')
  t.repo.updateLoan(t.loan.id, { remind: 0 }, t.a.id, 'remind')
  assert.equal((await t.run('2026-11-04')).length, 0, 'ปิดเตือน')
})

test('การ์ดบอกสลิปรอเลือก (B23 ข้อ 4)', async () => {
  const t = await setup()
  const card = str(reminderCard(t.ctx, t.repo.loan(t.loan.id)!, [{ n: 1, due: '2026-10-05', amount: 210000, paid: 0, missing: 210000, status: 'late', paid_on: null, pays: [] }], 0, 2))
  assert.match(card, /มีสลิปรอเลือก 2 ใบ/)
})

test('runJobs: เตือนผ่อนแยก try/catch จากสรุปยอด', async () => {
  const t = await setup()
  t.clock.t = at('2026-10-04')
  t.repo.allCouples = () => { throw new Error('boom') }
  const r = await runJobs(t.ctx)
  assert.equal(r.summary, null)
  assert.equal(r.loans?.sent, 1)
})

test('API: เลื่อน/ปิดเตือนเฉพาะผู้ให้ยืม · QR ยอดค้างของผู้ให้ยืม', async () => {
  const t = await setup()
  const srv = await listen(makeServer(t.ctx))
  const call = async (who: string, method: string, path: string, body?: unknown) => {
    const res = await fetch(srv.base + path, { method, headers: { authorization: `Bearer fake:${who}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: res.status, type: res.headers.get('content-type'), body: res.headers.get('content-type')?.includes('json') ? await res.json() : await res.arrayBuffer() }
  }
  try {
    const id = t.loan.id
    t.clock.t = at('2026-10-04')
    assert.equal((await call(B_ID, 'POST', `/api/loans/${id}/snooze`)).status, 403)
    const s = await call(A_ID, 'POST', `/api/loans/${id}/snooze`)
    assert.equal(s.status, 200)
    assert.equal((s.body as any).loan.snooze_until, '2026-10-11')
    assert.equal((await call(B_ID, 'PATCH', `/api/loans/${id}`, { remind: false })).status, 403)
    const off = await call(A_ID, 'PATCH', `/api/loans/${id}`, { remind: false })
    assert.equal((off.body as any).loan.remind, false)
    assert.equal((await call(A_ID, 'PATCH', `/api/loans/${id}`, { remind: 'x' })).status, 400)
    assert.equal((await call(B_ID, 'GET', `/api/loans/${id}/qr.png`)).status, 404, 'ผู้ให้ยืมยังไม่ตั้งพร้อมเพย์')
    t.repo.updateMember(t.a.id, { promptpay_id: '0800000001' })
    const qr = await call(B_ID, 'GET', `/api/loans/${id}/qr.png`)
    assert.equal(qr.status, 200)
    assert.equal(qr.type, 'image/png')
  } finally {
    await srv.close()
  }
})

test('เดโม: เลื่อนเตือน / ปิดเตือน ใน LocalAdapter', async () => {
  const m = new Map<string, string>()
  const storage = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) }
  const now = () => Date.parse('2026-09-29T20:30:00+07:00')
  const api = new LocalAdapter({ storage, seed: () => demoSeed(now()), now })
  const id = (await api.loans()).loans[0].id
  assert.equal((await api.loanAction(id, 'snooze')).loan.snooze_until, '2026-10-06')
  assert.equal((await api.setLoanRemind(id, false)).loan.remind, false)
  assert.equal(await api.loanQr(id), null)
})
