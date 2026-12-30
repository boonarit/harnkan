// B23: สลิปโอนให้กันเองระหว่างหนี้ active → เคลียร์ยอดหารกัน / ค่าผ่อน / ทั้งสอง / ถาม · ย้ายไปมา · ไม่นับ
// เอ ให้ บี ยืม ฿12,000 ผ่อน 6 × ฿2,100 · ทุกสลิปสังเคราะห์ (FakeSlipReader + รูปวาดเอง)
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { handlers } from '../src/bot.ts'
import { handleEvent } from '../src/line/router.ts'
import type { OutboxItem } from '../src/line/client.ts'
import { makeServer } from '../src/server.ts'
import { normalize, type SlipAi } from '../src/slip/vision.ts'
import { makeSlipPng } from './fixtures/make-slip.ts'
import { A_ID, B_ID, ev, listen, makeCtx } from './helpers/app.ts'

const DAY = '2026-09-29'
const at = (hm: string, day = DAY) => Date.parse(`${day}T${hm}:00+07:00`)
const iso = (ms: number) => new Date(ms).toISOString()
const PNG = await makeSlipPng({ title: 'FAKE BANK', lines: ['synthetic'] })
const B_TO_A = { sender_name: 'นาย บี ส.', receiver_name: 'นาย เอ ส.' }
const A_TO_B = { sender_name: 'นาย เอ ส.', receiver_name: 'นาย บี ส.' }

const txt = (out: OutboxItem[]) => JSON.stringify(out.map((o) => o.messages))
/** ปุ่ม postback บน Flex card (footer) */
const cardButtons = (out: OutboxItem[]) => out.flatMap((o) => o.messages).flatMap((m: any) => m.contents?.footer?.contents ?? []).map((b: any) => b.action)
const tapData = (out: OutboxItem[], label: string) => {
  const a = cardButtons(out).find((x: any) => x.label === label)
  assert.ok(a, `ไม่มีปุ่ม "${label}" ใน ${JSON.stringify(cardButtons(out).map((x: any) => x.label))}`)
  return a.data as string
}

async function setup(opts: { loan?: boolean } = {}) {
  const t = makeCtx({ now: at('19:00') })
  const send = (e: any) => handleEvent(t.ctx, e, handlers)
  await send(ev.text(A_ID, 'หวัดดี'))
  await send(ev.text(B_ID, 'หวัดดี'))
  t.line.take()
  const couple = t.repo.allCouples()[0]
  const [a, b] = t.repo.members(couple.id)
  let next: Partial<SlipAi> = {}
  t.ctx.slips = { read: async () => normalize({ type: 'transfer_slip', confidence: 0.99, datetime: iso(t.clock.t - 600_000), ...next } as Partial<SlipAi>) }
  let k = 0
  const slip = async (who: string, ai: Partial<SlipAi>) => {
    next = ai
    const id = `img${++k}`
    t.line.contents.set(id, PNG)
    await send(ev.image(who, id))
    return t.line.take()
  }
  const tap = async (who: string, data: string) => {
    await send(ev.postback(who, data))
    return t.line.take()
  }
  const say = async (who: string, text: string) => {
    await send(ev.text(who, text))
    return t.line.take()
  }
  const loan = t.repo.createLoan({ coupleId: couple.id, lender: a.id, borrower: b.id, title: 'ยืมเงิน', principal: 1200000, installment: 210000, count: 6, firstDue: '2026-10-05', createdBy: a.id })
  if (opts.loan !== false) t.repo.updateLoan(loan.id, { status: 'active', confirmed_at: iso(t.clock.t) }, b.id, 'confirm')
  const net = () => t.repo.ledger(couple.id, DAY).net
  const pays = () => t.repo.loanPayments(loan.id)
  const settles = () => t.repo.settlementsByDay(couple.id, DAY)
  const lastSlip = () => t.repo.db.prepare('SELECT * FROM slips ORDER BY id DESC LIMIT 1').get() as any
  return { ...t, send, couple, a, b, loan, slip, tap, say, net, pays, settles, lastSlip }
}

test('ข้อ 1: ยอด = ยอดหารกันที่ค้าง → เคลียร์ยอดเหมือนเดิม + ปุ่ม "เป็นค่าผ่อน" บน Flex card', async () => {
  const t = await setup()
  await t.say(A_ID, 'กาแฟ 90') // บี ค้าง เอ 45
  assert.equal(t.net(), 4500)
  const out = await t.slip(B_ID, { amount: 45, ...B_TO_A })
  assert.equal(t.net(), 0)
  assert.equal(t.pays().length, 0)
  assert.match(tapData(out, 'ผ่อน: ยืมเงิน'), /^fix:\d+:loan$/)
})

test('ข้อ 2: ค่างวดเต็ม → ค่าผ่อน (ยอดหารกันไม่เปลี่ยน) · การ์ด "รับค่าผ่อนงวด 1" + ปุ่มแก้ · ยอดตรงทั้งข้อ 1 และ 2 → ข้อ 1 ชนะ', async () => {
  const t = await setup()
  await t.say(A_ID, 'กาแฟ 90')
  let out = await t.slip(B_ID, { amount: 2100, ...B_TO_A })
  assert.equal(t.net(), 4500, 'ยอดหารกันไม่ถูกแตะ')
  assert.equal(t.pays().length, 1)
  assert.equal(t.pays()[0].amount_satang, 210000)
  assert.match(txt(out), /✓ รับค่าผ่อนงวด 1 แล้ว/)
  assert.match(txt(out), /จ่ายแล้ว 1\/6 งวด/)
  assert.match(txt(out), /คงเหลือ ฿10,500/)
  const menu = await t.tap(B_ID, tapData(out, 'ลงผิด? แก้ไข'))
  assert.ok(tapData(menu, 'เคลียร์ยอดหารกัน'))
  assert.ok(tapData(menu, 'ไม่นับสลิปนี้'))
  assert.equal(out.flatMap((o) => o.messages).some((m: any) => m.quickReply), false, 'ไม่ใช้ quick reply')

  // ยอดหารกันที่ค้าง = 2,100 พอดี → เคลียร์ยอดชนะ
  const t2 = await setup()
  await t2.say(A_ID, 'ค่าไฟ 4200')
  assert.equal(t2.net(), 210000)
  out = await t2.slip(B_ID, { amount: 2100, ...B_TO_A })
  assert.equal(t2.net(), 0)
  assert.equal(t2.pays().length, 0)
  assert.ok(tapData(out, 'ผ่อน: ยืมเงิน'))
})

test('ข้อ 2 รูปแบบอื่น: ยอดค้างงวดเก่าสุด (หลังจ่ายขาด) / ยอดคงเหลือทั้งหมด = ปิดหนี้', async () => {
  const t = await setup()
  t.repo.addLoanPayment({ loanId: t.loan.id, amount: 150000, paidAt: iso(t.clock.t), source: 'manual', createdBy: t.a.id })
  let out = await t.slip(B_ID, { amount: 600, ...B_TO_A })
  assert.match(txt(out), /รับค่าผ่อนงวด 1 แล้ว/)
  assert.equal(t.pays().length, 2)
  out = await t.slip(B_ID, { amount: 10500, ...B_TO_A })
  assert.match(txt(out), /ปิดหนี้แล้ว/)
  assert.equal(t.repo.loan(t.loan.id)!.status, 'closed')
})

test('ข้อ 3: ค่างวด + ยอดหารกัน → บันทึกทั้งสองจากสลิปเดียว + ปุ่ม "แยกผิด แก้" → กลับเป็นข้อ 4', async () => {
  const t = await setup()
  await t.say(A_ID, 'กาแฟ 90')
  const out = await t.slip(B_ID, { amount: 2145, ...B_TO_A })
  assert.equal(t.net(), 0, 'เคลียร์ 45')
  assert.equal(t.pays()[0].amount_satang, 210000)
  assert.equal(t.settles()[0].amount_satang, 4500)
  assert.equal(t.settles()[0].slip_id, t.pays()[0].slip_id)
  const back = await t.tap(B_ID, tapData(out, 'แยกผิด แก้'))
  assert.equal(t.net(), 4500)
  assert.equal(t.pays().length, 0)
  assert.match(txt(back), /นับเป็นอะไร/)
})

test('ข้อ 4: ยอดอื่น → ถาม · ระหว่างรอไม่นับ (อยู่ในสลิปที่ไม่นับ) · เลือก "ผ่อนบางส่วน" / "เคลียร์ยอดหารกัน"', async () => {
  const t = await setup()
  await t.say(A_ID, 'กาแฟ 90')
  const out = await t.slip(B_ID, { amount: 1000, ...B_TO_A })
  assert.match(txt(out), /สลิปโอน ฿1,000 นับเป็นอะไร/)
  assert.equal(t.net(), 4500)
  assert.equal(t.pays().length, 0)
  const s = t.lastSlip()
  assert.equal(s.ignored, 1)
  assert.equal(s.rule, 'loan_ask')
  assert.deepEqual(t.repo.ignoredSlips(t.couple.id, '2000-01-01').map((x) => x.id), [s.id])

  await t.tap(A_ID, tapData(out, 'ผ่อน: ยืมเงิน'))
  assert.equal(t.pays()[0].amount_satang, 100000)
  assert.equal(t.lastSlip().ignored, 0)
  assert.equal(t.lastSlip().rule, 'partner')

  const out2 = await t.slip(B_ID, { amount: 30, ...B_TO_A })
  await t.tap(B_ID, tapData(out2, 'เคลียร์ยอดหารกัน'))
  assert.equal(t.net(), 1500)
  assert.equal(t.settles()[0].from_member, t.b.id, 'ทิศจากสลิป ไม่ใช่คนส่งรูป')
})

test('ผู้ให้ยืมเป็นคนส่งสลิป (โอน บี → เอ) → ยังเป็นค่าผ่อน · โอนทิศกลับ (เอ → บี) ไม่จับคู่ + ปุ่ม "เงินให้ยืม · ไม่นับ"', async () => {
  const t = await setup()
  await t.slip(A_ID, { amount: 2100, ...B_TO_A })
  assert.equal(t.pays().length, 1)
  assert.equal(t.pays()[0].created_by, t.a.id)

  const out = await t.slip(A_ID, { amount: 5000, ...A_TO_B })
  assert.equal(t.pays().length, 1, 'ทิศกลับไม่เป็นค่าผ่อน')
  assert.equal(t.settles().length, 1)
  assert.equal(t.net(), 500000)
  await t.tap(A_ID, tapData(out, 'เงินให้ยืม · ไม่นับ'))
  assert.equal(t.net(), 0)
  assert.match(txt(await t.tap(A_ID, `fix:${t.lastSlip().id}:loan`)), /ไม่ใช่ค่าผ่อน/)
})

test('ส่งช้า 2 วัน: ไม่ถามสลิปเก่า · paid_at = วันบนสลิป (งวดแสดงวันจ่ายจริง) · ไม่มีหนี้ active ยังถามเหมือนเดิม', async () => {
  const t = await setup()
  const when = t.clock.t - 2 * 86400_000
  const out = await t.slip(B_ID, { amount: 2100, ...B_TO_A, datetime: iso(when) })
  assert.doesNotMatch(txt(out), /เก่ากว่า/)
  assert.equal(t.pays()[0].paid_at, iso(when))

  const t2 = await setup({ loan: false })
  const out2 = await t2.slip(B_ID, { amount: 2100, ...B_TO_A, datetime: iso(when) })
  assert.match(txt(out2), /เก่ากว่า 24 ชม\./)
})

test('ย้ายไปมา (ปุ่มแชท + API แอป): ยอดหารกันและยอดผ่อนถูกทุกขั้น · ไม่นับแล้วไม่เหลือ payment', async () => {
  const t = await setup()
  await t.say(A_ID, 'กาแฟ 90')
  const out = await t.slip(B_ID, { amount: 2100, ...B_TO_A })
  const sid = t.lastSlip().id
  await t.tap(B_ID, tapData(await t.tap(B_ID, tapData(out, 'ลงผิด? แก้ไข')), 'เคลียร์ยอดหารกัน'))
  assert.equal(t.pays().length, 0)
  assert.equal(t.net(), 4500 - 210000)
  const srv = await listen(makeServer(t.ctx))
  try {
    const call = (path: string) => fetch(srv.base + path, { method: 'POST', headers: { authorization: `Bearer fake:${A_ID}` } })
    assert.equal((await call(`/api/slips/${sid}/loan`)).status, 200)
    assert.equal(t.net(), 4500)
    assert.equal(t.pays()[0].amount_satang, 210000)
    assert.equal((await call(`/api/slips/${sid}/loan`)).status, 409, 'เป็นค่าผ่อนอยู่แล้ว')
    assert.equal((await call(`/api/slips/${sid}/unloan`)).status, 200)
    assert.equal(t.net(), 4500 - 210000)
    assert.equal(t.pays().length, 0)
    assert.equal((await call(`/api/slips/${sid}/loan`)).status, 200)
  } finally {
    await srv.close()
  }
  const audit = t.repo.db.prepare("SELECT entity, action FROM audit_log WHERE entity IN ('loan_payment','settlement') ORDER BY id").all() as any[]
  assert.deepEqual(audit.map((r) => `${r.entity}:${r.action}`), ['loan_payment:create', 'loan_payment:delete', 'settlement:create', 'settlement:delete', 'loan_payment:create', 'loan_payment:delete', 'settlement:create', 'settlement:delete', 'loan_payment:create'])

  await t.tap(B_ID, `fix:${sid}:ignore`)
  assert.equal(t.pays().length, 0)
  assert.equal(t.settles().length, 0)
  assert.equal(t.net(), 4500)
  assert.equal(t.repo.loan(t.loan.id)!.status, 'active')
})

test('หนี้ draft (ยังไม่ยืนยัน) ไม่จับคู่สลิป → เคลียร์ยอดตามเดิม', async () => {
  const t = await setup({ loan: false })
  await t.slip(B_ID, { amount: 2100, ...B_TO_A })
  assert.equal(t.pays().length, 0, 'draft = ยังไม่จับคู่')
  assert.equal(t.settles().length, 1)
})
