// ตัวตั้งต้นร่วมของเทสต์บัญชียืมสะสม (B25–B27): เอ ให้ บี ยืม ยอดยกมา ฿6,800 · สลิปสังเคราะห์ทั้งหมด
import assert from 'node:assert/strict'
import { handlers } from '../../src/bot.ts'
import { handleEvent } from '../../src/line/router.ts'
import type { OutboxItem } from '../../src/line/client.ts'
import { makeServer } from '../../src/server.ts'
import { normalize, type SlipAi } from '../../src/slip/vision.ts'
import { debtBalance } from '../../src/domain/debt.js'
import { makeSlipPng } from '../fixtures/make-slip.ts'
import { A_ID, B_ID, ev, listen, makeCtx } from './app.ts'

export const at = (day: string, hm = '10:00') => Date.parse(`${day}T${hm}:00+07:00`)
export const iso = (ms: number) => new Date(ms).toISOString()
export const str = (x: unknown) => JSON.stringify(x)
export const B_TO_A = { sender_name: 'นาย บี ส.', receiver_name: 'นาย เอ ส.' }
export const A_TO_B = { sender_name: 'นาย เอ ส.', receiver_name: 'นาย บี ส.' }
const PNG = await makeSlipPng({ title: 'FAKE BANK', lines: ['synthetic'] })

/** data ของปุ่ม (Flex footer หรือ quick reply) ตามป้าย */
export function button(out: OutboxItem[], label: string): string {
  const all = out.flatMap((o) => o.messages).flatMap((m: any) => [...(m.contents?.footer?.contents ?? []), ...(m.quickReply?.items ?? [])]).map((b: any) => b.action)
  const a = all.find((x: any) => x.label === label)
  assert.ok(a, `ไม่มีปุ่ม "${label}" ใน ${str(all.map((x: any) => x.label))}`)
  return a.data
}

export async function debtSetup(opts: { now?: number; opening?: number; active?: boolean; loan?: boolean } = {}) {
  const t = makeCtx({ now: opts.now ?? at('2026-09-29', '19:00') })
  const send = (e: any) => handleEvent(t.ctx, e, handlers)
  await send(ev.text(A_ID, 'หวัดดี'))
  await send(ev.text(B_ID, 'หวัดดี'))
  t.line.take()
  const couple = t.repo.coupleByGroup('C_fake_group')!
  const [a, b] = t.repo.members(couple.id)
  const now = iso(t.clock.t)
  if (opts.active !== false) {
    const d = t.repo.createDebt({ coupleId: couple.id, lender: a.id, borrower: b.id, remindDay: 1, target: null, createdBy: a.id, createdAt: now })
    const opening = opts.opening ?? 680000
    if (opening) t.repo.addDebtEntry({ debtId: d.id, kind: 'opening', amount: opening, occurredAt: now, createdBy: a.id, createdAt: now })
    t.repo.updateDebt(d.id, { status: 'active', confirmed_at: now, last_remind: now.slice(0, 10) }, b.id, 'confirm')
  }
  if (opts.loan) {
    const l = t.repo.createLoan({ coupleId: couple.id, lender: a.id, borrower: b.id, title: 'ยืมเงิน', principal: 1200000, installment: 210000, count: 6, firstDue: '2026-10-05', createdBy: a.id })
    t.repo.updateLoan(l.id, { status: 'active', confirmed_at: now }, b.id, 'confirm')
  }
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
  const tap = async (who: string, data: string) => (await send(ev.postback(who, data)), t.line.take())
  const say = async (who: string, text: string) => (await send(ev.text(who, text)), t.line.take())
  const debt = () => t.repo.debtsOf(couple.id)[0]
  const entries = () => t.repo.debtEntries(debt().id)
  const live = () => entries().filter((e) => e.status === 'active' && e.kind !== 'opening')
  const bal = () => debtBalance(entries())
  const net = () => t.repo.ledger(couple.id, t.repo.dayOf(couple, t.clock.t)).net
  const lastSlip = () => t.repo.db.prepare('SELECT * FROM slips ORDER BY id DESC LIMIT 1').get() as any
  /** เปิด server จริงแล้วเรียก API · ปิดเองเมื่อ fn จบ */
  const api = async (fn: (call: (who: string, method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>, base: string) => Promise<void>) => {
    const srv = await listen(makeServer(t.ctx))
    try {
      await fn(async (who, method, path, body) => {
        const res = await fetch(srv.base + path, { method, headers: { authorization: `Bearer fake:${who}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : str(body) })
        return { status: res.status, body: await res.json() }
      }, srv.base)
    } finally {
      await srv.close()
    }
  }
  return { ...t, send, couple, a, b, slip, tap, say, debt, entries, live, bal, net, lastSlip, api }
}
