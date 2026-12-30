// B25: บัญชียืมสะสม — โดเมน, สิทธิ์สองฝ่าย, API, ลบแล้วยังเห็น, เดโม
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { debtJson, dueIn, monthsLeft, periodSummary, remindCycle } from '../src/domain/debt.js'
import { ApiAdapter, LocalAdapter } from '../public/app/data/adapter.js'
import { demoSeed } from '../demo/seed.js'
import { A_ID, B_ID, ev } from './helpers/app.ts'
import { at, button, debtSetup, iso, str } from './helpers/debt.ts'

const E = (id: number, kind: string, amount_satang: number, day: string, status = 'active') => ({ id, kind, amount_satang, occurred_at: iso(at(day)), status, note: null, slip_id: null, created_by: 1, deleted_by: null })

test('ยอดวิ่ง: ลบ/รอยืนยันไม่นับแต่ยังแสดง · ยอดยกมาอยู่แรกเสมอ · คืนเกิน = ติดลบ', () => {
  const rows = [E(1, 'opening', 680000, '2026-10-10'), E(2, 'borrow', 50000, '2026-10-05'), E(3, 'borrow', 9900, '2026-10-11', 'deleted'), E(4, 'repay', 100000, '2026-10-12', 'pending'), E(5, 'repay', 800000, '2026-10-13')]
  const j = debtJson({ id: 1, remind_day: 1, target_satang: null, remind: 1 }, rows, '2026-10-20')
  assert.deepEqual(j.entries.map((e: any) => [e.id, e.balance]), [[5, -70000], [4, null], [3, null], [2, 730000], [1, 680000]])
  assert.equal(j.balance, -70000)
  assert.equal(j.months_left, null)
  assert.equal(j.period_from, '2026-10-01')
})

test('รอบเดือน: วันที่ 31 = วันสุดท้ายของเดือน · ข้ามปี · ยกมารอบหน้า = คงเหลือรอบนี้', () => {
  assert.equal(dueIn('2027-02', 31), '2027-02-28')
  assert.deepEqual(remindCycle('2027-01-01', 1), { due: '2027-01-01', from: '2026-12-01' })
  assert.deepEqual(remindCycle('2027-03-30', 31), { due: '2027-02-28', from: '2027-01-31' })
  const rows = [E(1, 'opening', 100000, '2026-10-10'), E(2, 'borrow', 5000, '2026-10-31'), E(3, 'repay', 20000, '2026-11-01'), E(4, 'borrow', 700, '2026-11-30'), E(5, 'borrow', 900, '2026-12-01')]
  const oct = periodSummary(rows, '2026-10-01', '2026-11-01')
  const nov = periodSummary(rows, '2026-11-01', '2026-12-01')
  assert.deepEqual(oct, { opening: 100000, borrowed: 5000, borrowed_count: 1, repaid: 0, repaid_count: 0, repaid_items: 0, repaid_items_count: 0, closing: 105000 })
  assert.equal(nov.opening, oct.closing)
  assert.equal(nov.closing, 85700)
  assert.equal(monthsLeft(85700, 20000), 5)
  assert.equal(monthsLeft(0, 20000), null)
})

test('เปิดบัญชี: คนสร้างยืนยันเองไม่ได้ · อีกฝ่ายยืนยัน · กดซ้ำได้ผลเดิม · มีได้ทีละ 1 · ยอดหารกันไม่เปลี่ยน', async () => {
  const t = await debtSetup({ active: false })
  await t.api(async (call) => {
    const body = { lender: t.a.id, opening: 680000, remind_day: 25, target: 200000 }
    const r = await call(A_ID, 'POST', '/api/debts', body)
    assert.equal(r.status, 201)
    const out = t.line.take()
    assert.match(str(out), /ยอดยกมา ฿6,800/)
    assert.match(str(out), /สรุปทุกวันที่ 25 · เป้าคืนเดือนละ ฿2,000/)
    assert.match(str(await t.tap(A_ID, button(out, 'ยืนยัน'))), /คนสร้างยืนยันเองไม่ได้/)
    assert.equal(t.debt().status, 'draft')
    assert.match(str(await t.tap(B_ID, button(out, 'ยืนยัน'))), /เริ่มบัญชียืมสะสมแล้ว · คงเหลือ ฿6,800/)
    assert.match(str(await t.tap(B_ID, button(out, 'ยืนยัน'))), /ยืนยันไปแล้ว/)
    assert.equal((await call(A_ID, 'POST', '/api/debts', body)).status, 409)
    const me = (await call(B_ID, 'GET', '/api/me')).body
    assert.deepEqual([me.has_debts, me.debt_lender], [true, t.a.id])
    for (const bad of [{ opening: -1 }, { opening: 1.5 }, { remind_day: 32 }, { target: 0 }, { lender: 999 }]) assert.equal((await call(A_ID, 'POST', '/api/debts', { ...body, ...bad })).status, 400, str(bad))
  })
  assert.equal(t.net(), 0)
})

test('ปฏิเสธแล้วไม่แสดง · draft เกิน 7 วันยืนยันไม่ได้', async () => {
  const t = await debtSetup({ active: false })
  await t.api(async (call) => {
    await call(A_ID, 'POST', '/api/debts', { lender: t.a.id, opening: 0 })
    await t.tap(B_ID, button(t.line.take(), 'ไม่ถูกต้อง'))
    assert.equal(t.debt().status, 'cancelled')
    assert.deepEqual((await call(A_ID, 'GET', '/api/debts')).body.debts, [])
    await call(A_ID, 'POST', '/api/debts', { lender: t.a.id, opening: 100 })
    t.clock.t += 8 * 86400_000
    assert.match(str(await t.tap(B_ID, button(t.line.take(), 'ยืนยัน'))), /หมดเวลายืนยัน/)
  })
})

test('คืนเป็นจำนวน: ผู้ยืมบันทึก = รอยืนยัน · ผู้ให้ยืมบันทึก = หักทันที · เกินยอด 409 · ทุกครั้งแจ้งกลุ่ม', async () => {
  const t = await debtSetup()
  const p = `/api/debts/${t.debt().id}/entries`
  await t.api(async (call) => {
    assert.equal((await call(B_ID, 'POST', p, { kind: 'repay', amount: 300000 })).status, 201)
    assert.equal(t.bal(), 680000, 'รอยืนยัน ยังไม่หัก')
    const out = t.line.take()
    assert.match(str(await t.tap(B_ID, button(out, 'ได้รับแล้ว'))), /ผู้ให้ยืมเท่านั้น/)
    assert.equal(t.bal(), 680000)
    assert.match(str(await t.tap(A_ID, button(out, 'ได้รับแล้ว'))), /รับคืน ฿3,000 แล้ว · คงเหลือ ฿3,800/)
    await t.tap(A_ID, button(out, 'ได้รับแล้ว'))
    assert.equal(t.bal(), 380000, 'กดซ้ำไม่หักซ้ำ')
    await call(A_ID, 'POST', p, { kind: 'repay', amount: 80000, note: 'เงินสด' })
    assert.equal(t.bal(), 300000)
    assert.equal(t.line.take().length, 1)
    assert.equal((await call(A_ID, 'POST', p, { kind: 'repay', amount: 300001 })).status, 409)
    assert.equal((await call(A_ID, 'POST', p, { kind: 'borrow', amount: 100, date: '2026-09-30' })).status, 400, 'อนาคต')
    assert.equal((await call(A_ID, 'POST', p, { kind: 'opening', amount: 100 })).status, 400)
  })
})

test('ลบ: ทั้งสองฝ่ายลบได้ ยังเห็นพร้อมคนลบ แจ้งกลุ่ม · ยอดยกมาลบไม่ได้', async () => {
  const t = await debtSetup()
  await t.say(B_ID, 'ยืม 500 ค่ายา')
  const id = t.debt().id
  const [open, e] = t.entries()
  await t.api(async (call) => {
    const r = await call(A_ID, 'DELETE', `/api/debts/${id}/entries/${e.id}`)
    assert.equal(r.status, 200)
    const row = r.body.debt.entries.find((x: any) => x.id === e.id)
    assert.deepEqual([row.status, row.deleted_by, row.balance, r.body.debt.balance], ['deleted', t.a.id, null, 680000])
    assert.match(str(t.line.take()), /เอลบ .*ค่ายา/)
    assert.equal((await call(A_ID, 'DELETE', `/api/debts/${id}/entries/${open.id}`)).status, 409)
  })
})

test('ปิดบัญชี: มียอดค้าง = ผู้ให้ยืมเท่านั้น · ยอด 0 ใครก็ปิดได้ · ปิดแล้วแก้ไม่ได้', async () => {
  const t = await debtSetup()
  const p = `/api/debts/${t.debt().id}`
  await t.api(async (call) => {
    assert.equal((await call(B_ID, 'POST', `${p}/close`)).status, 403)
    await call(A_ID, 'POST', `${p}/entries`, { kind: 'repay', amount: 680000 })
    assert.equal(t.debt().status, 'active', 'ยอด 0 บัญชียังเปิด')
    assert.equal((await call(B_ID, 'POST', `${p}/close`)).status, 200)
    assert.equal((await call(A_ID, 'POST', `${p}/entries`, { kind: 'borrow', amount: 100 })).status, 409)
    assert.equal((await call(A_ID, 'DELETE', `${p}/entries/${t.live()[0].id}`)).status, 409)
    assert.equal((await call(A_ID, 'PATCH', p, { remind: false })).status, 409)
  })
})

test('ข้าม couple = 404 ทุกเส้นทาง · postback ข้ามคู่ไม่มีผล', async () => {
  const t = await debtSetup()
  await t.say(B_ID, 'ยืม 500')
  const other = (e: any, u: string) => ({ ...e, source: { type: 'group', groupId: 'C_fake_group2', userId: u } })
  t.line.profiles.set('U_fake_c', 'ซี')
  t.line.profiles.set('U_fake_d', 'ดี')
  for (const u of ['U_fake_c', 'U_fake_d']) await t.send(other(ev.text(u, 'หวัดดี'), u))
  const p = `/api/debts/${t.debt().id}`
  const e = t.live()[0]
  await t.api(async (call) => {
    for (const [m, path, body] of [['GET', p], ['PATCH', p, { remind: false }], ['POST', `${p}/close`], ['POST', `${p}/entries`, { kind: 'borrow', amount: 1 }], ['DELETE', `${p}/entries/${e.id}`], ['POST', `${p}/entries/${e.id}/confirm`], ['GET', `${p}/qr.png?amount=100`]] as [string, string, unknown?][]) {
      assert.equal((await call('U_fake_c', m, path, body)).status, 404, `${m} ${path}`)
    }
  })
  await t.send(other(ev.postback('U_fake_c', `debt:del:${e.id}`), 'U_fake_c'))
  assert.equal(t.bal(), 730000)
})

test('QR: ยอดที่เลือกเอง · ผู้ให้ยืมยังไม่ตั้งพร้อมเพย์ = 404', async () => {
  const t = await debtSetup()
  await t.api(async (call, base) => {
    const url = `/api/debts/${t.debt().id}/qr.png`
    assert.equal((await call(B_ID, 'GET', `${url}?amount=200000`)).status, 404)
    await call(A_ID, 'PATCH', '/api/settings', { promptpay_id: '0800000001' })
    const r = await fetch(`${base}${url}?amount=200000`, { headers: { authorization: `Bearer fake:${B_ID}` } })
    assert.equal(r.headers.get('content-type'), 'image/png')
    await r.arrayBuffer()
    assert.equal((await call(B_ID, 'GET', url)).status, 400)
  })
})

test('ลบข้อมูลทั้งหมดของกลุ่ม → ไม่เหลือแถวบัญชียืม', async () => {
  const t = await debtSetup()
  await t.say(B_ID, 'ยืม 500')
  await t.api(async (call) => assert.equal((await call(A_ID, 'POST', '/api/wipe', { confirm: 'ลบ' })).status, 200))
  for (const tb of ['debts', 'debt_entries']) assert.equal((t.repo.db.prepare(`SELECT count(*) n FROM ${tb}`).get() as any).n, 0, tb)
})

test('เดโม: ยืมเพิ่ม คืน ลบ ใช้โดเมนชุดเดียวกัน', async () => {
  const mem = new Map<string, string>()
  const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) }
  const now = () => at('2026-09-29')
  const api = new LocalAdapter({ storage: store as any, seed: () => demoSeed(now()), now } as any)
  const d = (await api.debts()).debts[0]
  assert.equal(d.balance, 430000)
  const r = await api.addDebtEntry(d.id, { kind: 'repay', amount: 200000 })
  assert.equal(r.debt.balance, 230000)
  const back = await api.deleteDebtEntry(d.id, r.debt.entries[0].id)
  assert.equal(back.debt.balance, 430000)
  assert.equal(back.debt.entries[0].status, 'deleted')
  await assert.rejects(api.addDebtEntry(d.id, { kind: 'repay', amount: 430001 }))
  await api.debtAction(d.id, 'close')
  assert.equal((await api.createDebt({ lender: 1, opening: 0, target: null })).debt.status, 'active', 'เดโมข้ามขั้นยืนยัน')
})

test('แอปจริง: ApiAdapter ครบวงจรกับ server จริง', async () => {
  const t = await debtSetup({ active: false })
  await t.api(async (_call, base) => {
    const as = (u: string) => new ApiAdapter({ base, getToken: async () => `fake:${u}` })
    const [a, b] = [as(A_ID), as(B_ID)]
    const { debt } = await a.createDebt({ lender: t.a.id, opening: 100000, remind_day: 1, target: null })
    await b.debtAction(debt.id, 'confirm')
    await b.addDebtEntry(debt.id, { kind: 'borrow', amount: 5000, note: '', date: '2026-09-29' })
    const e = (await b.addDebtEntry(debt.id, { kind: 'repay', amount: 20000, note: 'เงินสด', date: '2026-09-28' })).debt.entries.find((x: any) => x.kind === 'repay')
    assert.equal(e.status, 'pending')
    assert.equal((await a.confirmDebtEntry(debt.id, e.id)).debt.balance, 85000)
    assert.equal((await a.deleteDebtEntry(debt.id, e.id)).debt.balance, 105000)
    assert.equal((await a.saveDebt(debt.id, { remind_day: 25, target: 50000, remind: true })).debt.months_left, 3)
    assert.equal((await a.debts()).debts.length, 1)
    assert.equal(await b.debtQr(debt.id, 100), null, 'ยังไม่ตั้งพร้อมเพย์')
    await a.saveSettings({ promptpay_id: '0800000001' })
    assert.match((await b.debtQr(debt.id, 100))!, /^blob:/)
    await a.debtAction(debt.id, 'close')
    assert.equal((await a.debt(debt.id)).debt.status, 'closed')
  })
})
