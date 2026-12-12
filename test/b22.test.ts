// B22: สร้าง/ยืนยันหนี้ผ่อน · สิทธิ์สองฝ่าย · ข้าม couple · คำสั่ง "ผ่อน" · เดโม
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { handlers } from '../src/bot.ts'
import { handleEvent } from '../src/line/router.ts'
import { makeServer } from '../src/server.ts'
import { LocalAdapter } from '../public/app/data/adapter.js'
import { demoSeed } from '../demo/seed.js'
import { A_ID, B_ID, ev, listen, makeCtx } from './helpers/app.ts'

const C_ID = 'U_fake_c'
const D_ID = 'U_fake_d'
const NEW = { title: 'ยืมเงิน', principal: 1200000, installment: 210000, count: 6, first_due: '2026-10-05' }

async function setup() {
  const t = makeCtx({ now: Date.parse('2026-09-29T10:00:00+07:00') })
  t.line.profiles.set(C_ID, 'ซี')
  t.line.profiles.set(D_ID, 'ดี')
  const send = (e: any) => handleEvent(t.ctx, e, handlers)
  await send(ev.text(A_ID, 'หวัดดี'))
  await send(ev.text(B_ID, 'หวัดดี'))
  const other = (u: string) => ({ ...ev.text(u, 'หวัดดี'), source: { type: 'group' as const, groupId: 'C_fake_group2', userId: u } })
  await send(other(C_ID))
  await send(other(D_ID))
  t.line.take()
  const srv = await listen(makeServer(t.ctx))
  const call = async (who: string, method: string, path: string, body?: unknown) => {
    const res = await fetch(srv.base + path, { method, headers: { authorization: `Bearer fake:${who}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: res.status, body: await res.json() }
  }
  const couple = t.repo.coupleByGroup('C_fake_group')!
  const [a, b] = t.repo.members(couple.id)
  const tap = async (who: string, data: string) => {
    await send(ev.postback(who, data))
    return JSON.stringify(t.line.take().map((o) => o.messages))
  }
  const say = async (who: string, text: string) => {
    await send(ev.text(who, text))
    return t.line.take()
  }
  return { ...t, srv, call, couple, a, b, tap, say }
}

test('สร้างในแอป → push การ์ดเข้ากลุ่ม · คนสร้างยืนยันเองไม่ได้ · อีกฝ่ายยืนยัน · กดซ้ำได้ผลเดิม', async () => {
  const t = await setup()
  try {
    const r = await t.call(A_ID, 'POST', '/api/loans', { ...NEW, lender: t.a.id, prior_count: 1 })
    assert.equal(r.status, 201)
    const id = r.body.loan.id
    assert.equal(r.body.loan.status, 'draft')
    const pushed = t.line.take()
    assert.equal(pushed.length, 1)
    assert.equal(pushed[0].kind, 'push')
    const card = JSON.stringify(pushed[0].messages)
    assert.match(card, /เอ ให้ บี ยืม ฿12,000/)
    assert.match(card, /ผ่อน 6 × ฿2,100 · รวม ฿12,600 · จ่ายแล้ว 1 งวด/)
    assert.match(card, new RegExp(`loan:${id}:ok`))
    assert.match(card, new RegExp(`loan:${id}:no`))

    // ก่อน active: ยอดผ่อนยังไม่นับ prior ใน status ของ repo (draft)
    assert.match(await t.tap(A_ID, `loan:${id}:ok`), /คนสร้างยืนยันเองไม่ได้/)
    assert.equal(t.repo.loan(id)!.status, 'draft')
    assert.equal((await t.call(A_ID, 'POST', `/api/loans/${id}/confirm`)).status, 403)

    assert.match(await t.tap(B_ID, `loan:${id}:ok`), /เริ่มติดตามผ่อนแล้ว · 1\/6 งวด · คงเหลือ ฿10,500/)
    assert.equal(t.repo.loan(id)!.status, 'active')
    const audits = () => t.repo.auditFor('loan', id).length
    const n = audits()
    assert.match(await t.tap(B_ID, `loan:${id}:ok`), /ยืนยันไปแล้ว/)
    assert.equal((await t.call(B_ID, 'POST', `/api/loans/${id}/confirm`)).status, 200)
    assert.equal(audits(), n, 'กดซ้ำไม่สร้างอะไรเพิ่ม')

    // มี active แล้ว สร้างใหม่ไม่ได้
    assert.equal((await t.call(B_ID, 'POST', '/api/loans', { ...NEW, lender: t.b.id })).status, 409)
  } finally {
    await t.srv.close()
  }
})

test('ผู้ผ่อนยกเลิก/ยกหนี้ไม่ได้ · ผู้ให้ยืมทำได้ · จ่ายไม่มีสลิป: ผู้ผ่อน = รอยืนยัน, ผู้ให้ยืม = นับทันที', async () => {
  const t = await setup()
  try {
    const id = (await t.call(B_ID, 'POST', '/api/loans', { ...NEW, lender: t.a.id })).body.loan.id
    assert.equal((await t.call(A_ID, 'POST', `/api/loans/${id}/confirm`)).status, 200)
    assert.equal((await t.call(B_ID, 'POST', `/api/loans/${id}/cancel`)).status, 403)
    assert.equal((await t.call(B_ID, 'POST', `/api/loans/${id}/forgive`)).status, 403)
    t.line.take()

    let r = await t.call(B_ID, 'POST', `/api/loans/${id}/payments`, { amount: 210000, paid_on: '2026-10-05' })
    assert.equal(r.status, 201)
    assert.equal(r.body.loan.paid, 0, 'ผู้ผ่อนบันทึก = ยังไม่นับ')
    const pid = r.body.loan.payments.find((p: any) => p.status === 'pending').id
    assert.match(JSON.stringify(t.line.take()), /รอเอยืนยันในแอป/)
    assert.equal((await t.call(B_ID, 'POST', `/api/loans/${id}/payments/${pid}/confirm`)).status, 403)
    r = await t.call(A_ID, 'POST', `/api/loans/${id}/payments/${pid}/confirm`)
    assert.equal(r.body.loan.paid, 210000)
    assert.equal(r.body.loan.items[0].paid_on, '2026-10-05')

    r = await t.call(A_ID, 'POST', `/api/loans/${id}/payments`, { amount: 210000 })
    assert.equal(r.body.loan.paid, 420000, 'ผู้ให้ยืมบันทึก = นับทันที')

    r = await t.call(A_ID, 'POST', `/api/loans/${id}/forgive`)
    assert.equal(r.status, 200)
    assert.equal(r.body.loan.status, 'closed')
    assert.equal(r.body.loan.forgiven, true)
  } finally {
    await t.srv.close()
  }
})

test('ข้าม couple = 404 · ปฏิเสธการ์ด = ยกเลิก · draft เกิน 7 วันไม่แสดงและยืนยันไม่ได้', async () => {
  const t = await setup()
  try {
    const id = (await t.call(A_ID, 'POST', '/api/loans', { ...NEW, lender: t.a.id })).body.loan.id
    for (const [m, path] of [['GET', `/api/loans/${id}`], ['POST', `/api/loans/${id}/confirm`], ['POST', `/api/loans/${id}/cancel`], ['POST', `/api/loans/${id}/payments`]] as const)
      assert.equal((await t.call(C_ID, m, path, m === 'POST' ? { amount: 100 } : undefined)).status, 404, `${m} ${path}`)
    assert.deepEqual((await t.call(C_ID, 'GET', '/api/loans')).body.loans, [])
    // ปุ่มจากกลุ่มอื่น (postback id ของคู่อื่น) → ไม่พบ
    const otherTap = { ...ev.postback(C_ID, `loan:${id}:ok`), source: { type: 'group' as const, groupId: 'C_fake_group2', userId: C_ID } }
    await handleEvent(t.ctx, otherTap, handlers)
    assert.match(JSON.stringify(t.line.take().map((o) => o.messages)), /ไม่พบรายการผ่อนนี้/)
    assert.equal(t.repo.loan(id)!.status, 'draft')

    assert.match(await t.tap(B_ID, `loan:${id}:no`), /ไม่บันทึกรายการผ่อนนี้/)
    assert.equal(t.repo.loan(id)!.status, 'cancelled')
    assert.match(await t.tap(B_ID, `loan:${id}:ok`), /ถูกยกเลิกไปแล้ว/)

    const id2 = (await t.call(A_ID, 'POST', '/api/loans', { ...NEW, lender: t.a.id })).body.loan.id
    assert.equal((await t.call(A_ID, 'GET', '/api/me')).body.has_loans, true)
    t.clock.t += 8 * 86400_000
    assert.deepEqual((await t.call(A_ID, 'GET', '/api/loans')).body.loans.map((l: any) => l.id), [], 'draft หมดอายุ + ยกเลิก ไม่แสดง')
    assert.match(await t.tap(B_ID, `loan:${id2}:ok`), /หมดเวลายืนยัน/)
    assert.equal(t.repo.loan(id2)!.status, 'draft')
  } finally {
    await t.srv.close()
  }
})

test('แชท "ผ่อน": ไม่มีหนี้ = ลิงก์ฟอร์ม · มีหนี้ = การ์ดสถานะ + ลิงก์ตาราง', async () => {
  const t = await setup()
  try {
    let out = JSON.stringify(await t.say(A_ID, 'ผ่อน'))
    assert.match(out, /ยังไม่มีรายการผ่อน/)
    const id = (await t.call(A_ID, 'POST', '/api/loans', { ...NEW, lender: t.a.id })).body.loan.id
    t.line.take()
    out = JSON.stringify(await t.say(A_ID, 'ผ่อน'))
    assert.match(out, /รอบีกดยืนยัน/)
    await t.tap(B_ID, `loan:${id}:ok`)
    out = JSON.stringify(await t.say(B_ID, 'ผ่อน'))
    assert.match(out, /จ่ายแล้ว 0\/6 งวด · คงเหลือ ฿12,600/)
    assert.match(out, /งวด 1 ครบ 5 ต.ค. · ฿2,100/)
    assert.equal(t.repo.expensesByDay(t.couple.id, '2026-09-29').length, 0, '"ผ่อน" ไม่ใช่รายการ')
  } finally {
    await t.srv.close()
  }
})

test('เดโม: มีหนี้ผ่อนสมมติ · LocalAdapter ใช้ loanJson เดียวกับ server', async () => {
  const m = new Map<string, string>()
  const storage = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) }
  const now = () => Date.parse('2026-09-29T20:30:00+07:00')
  const api = new LocalAdapter({ storage, seed: () => demoSeed(now()), now })
  assert.equal((await api.me()).has_loans, true)
  const { loans } = await api.loans()
  assert.equal(loans.length, 1)
  const l = loans[0]
  assert.equal(l.total, 1260000)
  assert.equal(l.paid_count, 2)
  assert.equal((await api.loan(l.id)).loan.items.length, 6)
  const after = await api.addLoanPayment(l.id, { amount: 210000 })
  assert.equal(after.loan.paid_count, 3)
})
