// /api/debts* (B25) · ตรวจ couple ของผู้เรียกทุกครั้ง (ข้าม couple = 404)
import type { IncomingMessage, ServerResponse } from 'node:http'
import QRCode from 'qrcode'
import type { Ctx } from '../app.ts'
import { addEntry, answerDebt, changeEntryFromApp, createDebt, debtView, endDebt, pairEntryFromApp, setDebt, visibleDebts, type DebtResult } from '../debt.ts'
import { HttpError, send } from '../http.ts'
import { loanToday } from '../loan.ts'
import { promptpayPayload } from '../promptpay/qr.ts'
import { date } from './loans.ts'
import { amount, bad, isInt, jsonBody, text, type Auth } from './routes.ts'

const day = (v: unknown) => {
  if (!isInt(v, 1, 31)) throw bad('remind_day ต้องเป็น 1–31')
  return v as number
}
const target = (v: unknown) => (v === null ? null : amount(v))

export async function handleDebtApi(ctx: Ctx, a: Auth, req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
  const p = url.pathname
  if (!p.startsWith('/api/debts')) return false
  const M = req.method
  const done = (r: DebtResult, status = 200) => {
    if (!r.ok) throw new HttpError(r.status, r.text)
    send(res, status, { debt: debtView(ctx, ctx.repo.debt(r.debt.id)!), message: r.text })
    return true
  }
  if (p === '/api/debts' && M === 'GET') return send(res, 200, { debts: visibleDebts(ctx, a.couple.id).map((d) => debtView(ctx, d)) }), true
  if (p === '/api/debts' && M === 'POST') {
    if (a.members.length < 2) throw bad('ต้องมีสมาชิกครบ 2 คนก่อน')
    const b = await jsonBody(req)
    if (!a.members.some((x) => x.id === b.lender)) throw bad('lender ต้องเป็นสมาชิกของคู่นี้')
    return done(await createDebt(ctx, a, { lender: b.lender as number, opening: b.opening === 0 ? 0 : amount(b.opening), remindDay: day(b.remind_day ?? 1), target: target(b.target ?? null) }), 201)
  }
  const m = p.match(/^\/api\/debts\/(\d{1,12})(?:\/(.+))?$/)
  const d = m && ctx.repo.debt(Number(m[1]))
  if (!m || !d || d.couple_id !== a.couple.id) throw new HttpError(404, 'ไม่พบบัญชียืม')
  const sub = m[2]
  if (!sub && M === 'GET') return send(res, 200, { debt: debtView(ctx, d) }), true
  if (!sub && M === 'PATCH') {
    const b = await jsonBody(req)
    if (b.remind !== undefined && typeof b.remind !== 'boolean') throw bad('remind ต้องเป็น true/false')
    return done(await setDebt(ctx, a, d.id, {
      ...(b.remind === undefined ? {} : { remind: b.remind as boolean }), ...(b.remind_day === undefined ? {} : { remindDay: day(b.remind_day) }), ...(b.target === undefined ? {} : { target: target(b.target) }),
    }))
  }
  if (M === 'POST' && (sub === 'confirm' || sub === 'reject')) return done(answerDebt(ctx, a, d.id, sub === 'confirm'))
  if (M === 'POST' && (sub === 'cancel' || sub === 'close')) return done(await endDebt(ctx, a, d.id, sub))
  if (M === 'POST' && sub === 'entries') {
    const b = await jsonBody(req)
    if (b.kind !== 'borrow' && b.kind !== 'repay') throw bad('kind ต้องเป็น borrow/repay')
    const on = b.date === undefined ? loanToday(ctx) : date(b.date, 'date')
    if (on > loanToday(ctx)) throw bad('ลงวันที่ล่วงหน้าไม่ได้')
    const at = on === loanToday(ctx) ? ctx.now() : Date.parse(`${on}T12:00:00+07:00`)
    return done(await addEntry(ctx, a, d.id, { kind: b.kind, amount: amount(b.amount), note: b.note ? text(b.note, 'note', 60) : null, occurredAt: new Date(at).toISOString() }), 201)
  }
  const e = sub?.match(/^entries\/(\d{1,12})(\/confirm)?$/)
  if (e && ((e[2] && M === 'POST') || (!e[2] && (M === 'DELETE' || M === 'PATCH')))) {
    if (ctx.repo.debtEntry(Number(e[1]))?.debt_id !== d.id) throw new HttpError(404, 'ไม่พบรายการ')
    if (M === 'PATCH') {
      const { pays } = await jsonBody(req)
      if (pays !== null && !isInt(pays, 1, Number.MAX_SAFE_INTEGER)) throw bad('pays ต้องเป็น id รายการยืม หรือ null')
      return done(await pairEntryFromApp(ctx, a, Number(e[1]), pays as number | null))
    }
    return done(await changeEntryFromApp(ctx, a, Number(e[1]), e[2] ? 'pay' : 'del'))
  }
  // QR สร้างสด ยอดที่จะคืนเลือกเองได้ (?amount= สตางค์)
  if (sub === 'qr.png' && M === 'GET') {
    const to = a.members.find((x) => x.id === d.lender)
    const amt = amount(Number(url.searchParams.get('amount')))
    if (d.status !== 'active' || !to?.promptpay_id) throw new HttpError(404, 'ผู้ให้ยืมยังไม่ได้ตั้งพร้อมเพย์')
    const png = await QRCode.toBuffer(promptpayPayload(to.promptpay_id, amt), { width: 480, margin: 2 })
    return send(res, 200, png, { 'content-type': 'image/png', 'cache-control': 'no-store' }), true
  }
  throw new HttpError(404, 'ไม่พบ')
}
