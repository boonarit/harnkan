// B28: คืนเท่ารายการที่ยืม → จับคู่ "คืนแล้ว" · ยอดรวมไม่ขึ้นกับการจับคู่
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { payable } from '../src/domain/debt.js'
import { LocalAdapter } from '../public/app/data/adapter.js'
import { demoSeed } from '../demo/seed.js'
import { runDebtReminders } from '../src/jobs/debtReminders.ts'
import { debtView } from '../src/debt.ts'
import { A_ID, B_ID } from './helpers/app.ts'
import { at, B_TO_A, button, debtSetup, str } from './helpers/debt.ts'

async function setup(o = {}) {
  const t = await debtSetup(o)
  const view = () => debtView(t.ctx, t.debt()).entries as any[]
  const item = (note: string) => view().find((e) => e.note === note)
  const repay = () => view().find((e) => e.kind === 'repay' && e.status !== 'deleted')
  return { ...t, view, item, repay }
}

test('ค่าตั๋ว 4,000 → โอนคืน 4,000 = คืนแล้ว · แก้เป็นก้อนได้ · ยอดเท่าเดิม', async () => {
  const t = await setup()
  await t.say(B_ID, 'ยืม 4000 ค่าตั๋วเครื่องบิน')
  await t.say(B_ID, 'ยืม 500 ค่ายา')
  const out = await t.slip(B_ID, { amount: 4000, ...B_TO_A })
  assert.match(str(out), /คืน \\"ค่าตั๋วเครื่องบิน\\" แล้ว/)
  assert.ok(button(out, 'ลงผิด? แก้ไข'))
  assert.deepEqual([t.bal(), t.item('ค่าตั๋วเครื่องบิน').paid, t.item('ค่ายา').paid, t.repay().pays], [730000, true, false, 'ค่าตั๋วเครื่องบิน'])
  assert.match(str(await t.tap(A_ID, button(out, 'ไม่ใช่ คืนเป็นก้อน'))), /คืนเป็นก้อนแล้ว.*คงเหลือ ฿7,300/)
  assert.deepEqual([t.bal(), t.item('ค่าตั๋วเครื่องบิน').paid, t.repay().pays], [730000, false, null])
})

test('คืนยอดอื่น = เป็นก้อน · รายการที่คืนแล้วไม่ถูกจับคู่ซ้ำ', async () => {
  const t = await setup()
  await t.say(B_ID, 'ยืม 2000 ค่าตั๋ว')
  await t.slip(B_ID, { amount: 3000, ...B_TO_A })
  assert.equal(t.repay().pays, null)
  await t.slip(B_ID, { amount: 2000, ...B_TO_A })
  const out = await t.slip(B_ID, { amount: 2000, ...B_TO_A })
  assert.match(str(out), /คืนบัญชียืมสะสมแล้ว/)
  assert.equal(t.view().filter((e) => e.pays).length, 1)
  assert.equal(t.bal(), 680000 + 200000 - 700000)
})

test('หลายรายการยอดเท่ากัน → หักก่อนแล้วให้เลือก · กดเลือกซ้ำรายการที่ถูกคืนแล้วไม่ได้', async () => {
  const t = await setup()
  await t.say(B_ID, 'ยืม 1000 ค่ารถ')
  await t.say(B_ID, 'ยืม 1000 ค่าเสื้อ')
  const out = await t.slip(B_ID, { amount: 1000, ...B_TO_A })
  assert.match(str(out), /คืนรายการไหน/)
  assert.deepEqual([t.bal(), t.repay().pays], [780000, null])
  const car = button(out, 'คืน ค่ารถ')
  await t.tap(B_ID, car)
  assert.deepEqual([t.bal(), t.item('ค่ารถ').paid, t.item('ค่าเสื้อ').paid], [780000, true, false])
  const out2 = await t.slip(B_ID, { amount: 1000, ...B_TO_A })
  assert.match(str(out2), /ค่าเสื้อ/, 'เหลือรายการเดียว จับคู่เอง')
  const second = t.view().find((e) => e.pays === 'ค่าเสื้อ').id
  assert.match(str(await t.tap(B_ID, `debt:pair:${second}:${car.split(':')[3]}`)), /ถูกคืนหรือลบไปแล้ว/)
})

test('ลบการคืน → รายการยืมกลับเป็นยังไม่คืน · ลบรายการยืม → การคืนเป็นก้อน', async () => {
  const t = await setup()
  await t.say(B_ID, 'ยืม 4000 ค่าตั๋ว')
  const out = await t.slip(B_ID, { amount: 4000, ...B_TO_A })
  await t.tap(B_ID, button(await t.tap(B_ID, button(out, 'ลงผิด? แก้ไข')), 'ไม่นับสลิปนี้'))
  assert.equal(t.item('ค่าตั๋ว').paid, false)
  await t.tap(B_ID, `fix:${t.lastSlip().id}:debt`)
  assert.equal(t.item('ค่าตั๋ว').paid, true)
  await t.tap(B_ID, `debt:del:${t.item('ค่าตั๋ว').id}`)
  assert.deepEqual([t.repay().pays, t.bal()], [null, 280000])
})

test('ยอดรวมเคยหมดแล้ว → รายการเก่าไม่ถูกจับคู่กับการคืนใหม่', () => {
  const e = (id: number, kind: string, amount_satang: number) => ({ id, kind, amount_satang, occurred_at: `2026-10-0${id}T05:00:00.000Z`, status: 'active', pays_id: null })
  const rows = [e(1, 'borrow', 500), e(2, 'borrow', 700), e(3, 'repay', 1200), e(4, 'borrow', 700)]
  assert.deepEqual(payable(rows, 500).map((x) => x.id), [])
  assert.deepEqual(payable(rows, 700).map((x) => x.id), [4])
})

test('ในแอป: คืนไม่มีสลิปรอยืนยันก่อนขึ้น "คืนแล้ว" · สลับก้อน/รายการ · แจ้งกลุ่ม · id มั่วไม่ผ่าน', async () => {
  const t = await setup()
  await t.say(B_ID, 'ยืม 4000 ค่าตั๋ว')
  const p = `/api/debts/${t.debt().id}/entries`
  await t.api(async (call) => {
    await call(B_ID, 'POST', p, { kind: 'repay', amount: 400000 })
    assert.match(str(t.line.take()), /ตรงกับ/)
    const r = t.repay()
    assert.equal(t.item('ค่าตั๋ว').paid, false, 'ยังไม่ยืนยัน')
    await call(A_ID, 'POST', `${p}/${r.id}/confirm`)
    assert.equal(t.item('ค่าตั๋ว').paid, true)
    t.line.take()
    const lump = await call(B_ID, 'PATCH', `${p}/${r.id}`, { pays: null })
    assert.deepEqual(lump.body.debt.entries.find((e: any) => e.id === r.id).choices, [{ id: t.item('ค่าตั๋ว').id, label: 'ค่าตั๋ว' }])
    assert.equal(t.line.take().length, 1)
    assert.equal((await call(B_ID, 'PATCH', `${p}/${r.id}`, { pays: t.item('ค่าตั๋ว').id })).status, 200)
    for (const [pays, code] of [[999, 409], [r.id, 409], ['1', 400], [undefined, 400]] as [unknown, number][]) assert.equal((await call(B_ID, 'PATCH', `${p}/${r.id}`, { pays })).status, code, str(pays))
    assert.equal((await call(B_ID, 'PATCH', `${p}/${t.item('ค่าตั๋ว').id}`, { pays: null })).status, 404, 'ไม่ใช่การคืน')
  })
})

test('การ์ดรายเดือนแยก คืนตามรายการ / คืนเป็นก้อน', async () => {
  const t = await setup()
  await t.say(B_ID, 'ยืม 4000 ค่าตั๋ว')
  await t.slip(B_ID, { amount: 4000, ...B_TO_A })
  await t.slip(B_ID, { amount: 3000, ...B_TO_A })
  t.clock.t = at('2026-10-01')
  await runDebtReminders(t.ctx)
  const card = str(t.line.take())
  assert.match(card, /คืนตามรายการ.*−฿4,000 \(1 ครั้ง\).*คืนเป็นก้อน.*−฿3,000 \(1 ครั้ง\).*฿3,800/)
})

test('เดโม: จับคู่และแก้เป็นก้อน', async () => {
  const mem = new Map<string, string>()
  const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k) }
  const now = () => at('2026-09-29')
  const api = new LocalAdapter({ storage, seed: () => demoSeed(now()), now } as any)
  const id = (await api.debts()).debts[0].id
  const r = (await api.addDebtEntry(id, { kind: 'repay', amount: 50000 })).debt.entries[0]
  assert.equal(r.pays, 'ค่ายา')
  assert.equal((await api.pairDebtEntry(id, r.id, null)).debt.entries[0].pays, null)
})
