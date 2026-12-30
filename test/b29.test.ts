// B29: แก้รายการของวันที่สรุปไปแล้ว → ยอดเคลียร์ QR ข้อความหลังโอน การ์ดในกลุ่ม และหน้าประวัติ ต้องเป็นยอดหลังแก้
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { handlers } from '../src/bot.ts'
import { runSummary } from '../src/jobs/summary.ts'
import { handleEvent } from '../src/line/router.ts'
import { promptpayPayload } from '../src/promptpay/qr.ts'
import { makeServer } from '../src/server.ts'
import { recordSettlement } from '../src/settle.ts'
import { decodeQr } from '../src/slip/qr.ts'
import { A_ID, B_ID, ev, listen, makeCtx } from './helpers/app.ts'

const D = '2026-09-28'
const at = (day: string, hm: string) => Date.parse(`${day}T${hm}:00+07:00`)
const PP = '0800000002'

/** บีจ่าย 310 หารครึ่ง → สรุปวันที่ 28 ว่าเอโอน 155 → เช้าวันที่ 29 */
async function setup() {
  const t = makeCtx({ now: at(D, '10:00') })
  const send = (e: any) => handleEvent(t.ctx, e, handlers)
  for (const [u, x] of [[A_ID, 'หวัดดี'], [B_ID, 'หวัดดี'], [B_ID, 'ซูเปอร์ 310']]) await send(ev.text(u, x))
  const couple = t.repo.coupleByGroup('C_fake_group')!
  const [a, b] = t.repo.members(couple.id)
  t.repo.updateMember(b.id, { promptpay_id: PP })
  t.clock.t = at(D, '21:05')
  await runSummary(t.ctx)
  t.clock.t = at('2026-09-29', '09:00')
  const srv = await listen(makeServer(t.ctx))
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(srv.base + path, { method, headers: { authorization: `Bearer fake:${A_ID}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) })
    return { status: r.status, body: (r.headers.get('content-type') ?? '').includes('json') ? await r.json() as any : Buffer.from(await r.arrayBuffer()) }
  }
  const e = t.repo.expensesByDay(couple.id, D)[0]
  const summary = () => t.repo.summary(couple.id, D)!
  const cards = () => t.line.outbox.filter((s) => s.kind === 'push')
  const pay = (satang: number) => recordSettlement(t.ctx, couple, a, b, satang, null, a.id)
  return { ...t, send, couple, a, b, srv, call, e, summary, cards, pay }
}
type T = Awaited<ReturnType<typeof setup>>
const run = (name: string, fn: (t: T) => Promise<void>) => test(name, async () => {
  const t = await setup()
  try { await fn(t) } finally { await t.srv.close() }
})
const toMine = (t: T) => t.call('PATCH', `/api/expenses/${t.e.id}`, { split_mode: 'theirs' })
/** การ์ดส่งหลังตอบ API → รอจนมีข้อความใหม่ */
async function waitPush(t: T, n: number) {
  for (let i = 0; i < 50 && t.cards().length < n; i++) await new Promise((r) => setTimeout(r, 10))
  assert.equal(t.cards().length, n)
  return JSON.stringify(t.cards()[n - 1].messages)
}

run('แท็บเคลียร์ยอด + QR ในแอป = ยอดหลังแก้ · ไม่ดึงบิลใหม่ของวันนี้มาปน', async (t) => {
  assert.equal((await t.call('GET', '/api/today')).body.pending.amount, 15500)
  await toMine(t)
  await t.send(ev.text(B_ID, 'กาแฟ 100'))
  const { pending, net } = (await t.call('GET', '/api/today')).body
  assert.deepEqual([pending.amount, pending.from, pending.summary_date], [31000, t.a.id, D])
  assert.equal(net, -36000)
  assert.equal(await decodeQr((await t.call('GET', '/api/settle/qr.png')).body), promptpayPayload(PP, 31000))
})

run('โอนยอดหลังแก้ → เคลียร์ ไม่ใช่ "โอนเกิน" · สรุปคืนถัดไปเป็น 0', async (t) => {
  await toMine(t)
  assert.match(t.pay(31000), /เคลียร์แล้ว/)
  assert.equal(t.summary().settled, 1)
  assert.equal((await t.call('GET', '/api/today')).body.pending, null)
  t.clock.t = at('2026-09-29', '21:05')
  await runSummary(t.ctx)
  assert.equal(t.repo.summary(t.couple.id, '2026-09-29')!.net_satang, 0)
})

run('โอนตาม QR เก่า → บอกว่ายังขาด ไม่ใช่ "ไม่มีใครติดใคร" · ลบการโอนที่สองแล้วยอดค้างกลับมา', async (t) => {
  await toMine(t)
  assert.match(t.pay(15500), /ยังขาด ฿155/)
  const p = async () => (await t.call('GET', '/api/today')).body.pending
  assert.deepEqual([(await p()).amount, (await p()).summary_date], [15500, D])
  assert.match(t.pay(15500), /เคลียร์แล้ว/)
  const last = t.repo.settlementsByDay(t.couple.id, '2026-09-29').at(-1)!
  await t.call('DELETE', `/api/settlements/${last.id}`)
  assert.equal(t.summary().settled, 0)
  assert.deepEqual([(await p()).amount, (await p()).summary_date], [15500, D])
})

run('แก้ในแอป → กลุ่มได้การ์ดใหม่ + QR ยอดใหม่ · รูป QR เก่าถูกลบ · แก้อย่างอื่นที่ยอดไม่เปลี่ยน = ไม่ส่ง', async (t) => {
  const old = t.summary().qr_token!
  assert.equal(t.cards().length, 1)
  await toMine(t)
  const card = await waitPush(t, 2)
  assert.match(card, /฿310\.00/)
  assert.match(card, /แทนการ์ดเดิม ฿155\.00/)
  const token = t.summary().qr_token!
  assert.ok(card.includes(token))
  assert.equal(await decodeQr(readFileSync(join(t.dir, 'qr', `${token}.png`))), promptpayPayload(PP, 31000))
  assert.equal(existsSync(join(t.dir, 'qr', `${old}.png`)), false)
  await t.call('PATCH', `/api/expenses/${t.e.id}`, { merchant: 'ชื่อใหม่' })
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(t.cards().length, 2)
})

run('แก้จากปุ่มใน LINE และ "ยกเลิก" ก็ส่งการ์ดใหม่ · ยอดเหลือ 0 = บอกว่าไม่ต้องโอน', async (t) => {
  await t.send(ev.postback(A_ID, `split:${t.e.id}:theirs`))
  assert.match(await waitPush(t, 2), /฿310\.00/)
  await t.send(ev.text(B_ID, 'ยกเลิก'))
  assert.match(await waitPush(t, 3), /ไม่ต้องโอน/)
  assert.equal(t.summary().qr_token, null)
  assert.equal((await t.call('GET', '/api/today')).body.pending, null)
})

run('สรุปที่เคลียร์แล้ว: แก้ย้อนหลังไม่ส่งการ์ด · ส่วนต่างเข้ายอดสด', async (t) => {
  t.pay(15500)
  await toMine(t)
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(t.cards().length, 1)
  const { pending } = (await t.call('GET', '/api/today')).body
  assert.deepEqual([pending.amount, pending.summary_date], [15500, null])
})

run('push การ์ดใหม่ล้ม → การแก้ยังสำเร็จและยอดในแอปถูก', async (t) => {
  t.ctx.line.push = async () => { throw new Error('quota') }
  assert.equal((await toMine(t)).status, 200)
  assert.equal((await t.call('GET', '/api/today')).body.pending.amount, 31000)
})

run('ประวัติ: ยอดของวันที่แก้ = ยอดหลังแก้ พร้อมส่วนต่างและวันที่คิดส่วนต่าง · แก้กลับ = ไม่มีหมายเหตุ', async (t) => {
  const day = async () => (await t.call('GET', '/api/days?month=2026-09')).body.days.find((d: any) => d.date === D)
  await toMine(t)
  const x = await day()
  assert.deepEqual([x.net, x.adjusted, x.adjusted_on], [-31000, -15500, ['2026-09-29']])
  await t.call('PATCH', `/api/expenses/${t.e.id}`, { split_mode: 'half' })
  const y = await day()
  assert.deepEqual([y.net, y.adjusted], [-15500, undefined])
})

run('ข้ามเวลาสรุปแล้วแต่งานสรุปยังไม่รัน → ยอดหลังแก้ไม่ย้อนกลับเป็นยอดเก่า', async (t) => {
  await toMine(t)
  t.clock.t = at('2026-09-29', '21:03')
  assert.equal((await t.call('GET', '/api/today')).body.pending.amount, 31000)
  assert.match(t.pay(31000), /เคลียร์แล้ว/)
  t.clock.t = at('2026-09-29', '21:10')
  await runSummary(t.ctx)
  assert.equal(t.repo.summary(t.couple.id, '2026-09-29')!.net_satang, 0)
})

run('push การ์ดแรกล้ม → โอนบางส่วน → ส่งซ้ำ: ยอดบนการ์ดกับ QR ตรงกัน', async (t) => {
  await t.send(ev.text(B_ID, 'ข้าว 310'))
  const push = t.ctx.line.push
  t.clock.t = at('2026-09-29', '21:05')
  t.ctx.line.push = async () => { throw new Error('ล่ม') }
  await runSummary(t.ctx)
  t.ctx.line.push = push
  t.pay(10000)
  await runSummary(t.ctx)
  const s = t.repo.summary(t.couple.id, '2026-09-29')!
  assert.match(JSON.stringify(t.cards().at(-1)!.messages), /฿210\.00/)
  assert.equal(await decodeQr(readFileSync(join(t.dir, 'qr', `${s.qr_token}.png`))), promptpayPayload(PP, 21000))
})

run('โอน → แก้ → โอนส่วนต่าง → ลบการโอนแรก: เรียกเก็บเท่าที่ค้างจริง ไม่ซ้ำสองเท่า', async (t) => {
  t.pay(15500)
  await toMine(t)
  t.pay(15500)
  const first = t.repo.settlementsByDay(t.couple.id, '2026-09-29')[0]
  await t.call('DELETE', `/api/settlements/${first.id}`)
  const { pending, net } = (await t.call('GET', '/api/today')).body
  assert.deepEqual([pending.amount, net], [15500, -15500])
  t.pay(15500)
  assert.equal((await t.call('GET', '/api/today')).body.net, 0)
})

run('ปิดยอดเป็น 0 ตอนยอดสดกลับทิศ → สรุปเก่าไม่กลับมาทวง', async (t) => {
  await t.send(ev.text(A_ID, 'ของใช้ 500'))
  await t.call('POST', '/api/settle/close')
  await t.send(ev.text(A_ID, 'น้ำ 20'))
  const { pending } = (await t.call('GET', '/api/today')).body
  assert.deepEqual([pending.amount, pending.from], [1000, t.b.id])
})
