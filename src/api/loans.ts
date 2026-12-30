// /api/loans* (B22) · ตรวจ couple ของผู้เรียกทุกครั้ง (ข้าม couple = 404)
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Ctx } from '../app.ts'
import { HttpError, send } from '../http.ts'
import QRCode from 'qrcode'
import { answerLoan, createLoan, endLoan, loanQrAmount, loanView, manualPayment, remindLoan, visibleLoans, type LoanResult } from '../loan.ts'
import { promptpayPayload } from '../promptpay/qr.ts'
import { amount, bad, isInt, jsonBody, text, type Auth } from './routes.ts'

const DATE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/
export function date(v: unknown, field: string) {
  if (typeof v !== 'string' || !DATE.test(v) || Number.isNaN(Date.parse(v)) || new Date(v).toISOString().slice(0, 10) !== v) throw bad(`${field} ต้องเป็น YYYY-MM-DD`)
  return v
}

function ownLoan(ctx: Ctx, a: Auth, id: string) {
  const l = ctx.repo.loan(Number(id))
  if (!l || l.couple_id !== a.couple.id) throw new HttpError(404, 'ไม่พบรายการผ่อน')
  return l
}

function done(ctx: Ctx, res: ServerResponse, r: LoanResult, status = 200) {
  if (!r.ok) throw new HttpError(r.status, r.text)
  send(res, status, { loan: loanView(ctx, r.loan), message: r.text })
  return true
}

export async function handleLoanApi(ctx: Ctx, a: Auth, req: IncomingMessage, res: ServerResponse, p: string): Promise<boolean> {
  if (!p.startsWith('/api/loans')) return false
  const M = req.method
  let m: RegExpMatchArray | null
  if (p === '/api/loans') {
    if (M === 'GET') return send(res, 200, { loans: visibleLoans(ctx, a.couple.id).map((l) => loanView(ctx, l)) }), true
    if (M === 'POST') {
      if (a.members.length < 2) throw bad('ต้องมีสมาชิกครบ 2 คนก่อน')
      const b = await jsonBody(req)
      if (!a.members.some((x) => x.id === b.lender)) throw bad('lender ต้องเป็นสมาชิกของคู่นี้')
      if (!isInt(b.count, 1, 120)) throw bad('count ต้องเป็น 1–120 งวด')
      const prior = b.prior_count === undefined ? 0 : b.prior_count
      if (!isInt(prior, 0, (b.count as number) - 1)) throw bad('prior_count ต้องน้อยกว่าจำนวนงวด')
      const r = await createLoan(ctx, a, {
        title: text(b.title ?? 'ยืมเงิน', 'title', 40), lender: b.lender as number, principal: amount(b.principal), installment: amount(b.installment),
        count: b.count as number, firstDue: date(b.first_due, 'first_due'), priorCount: prior as number,
      })
      return done(ctx, res, r, 201)
    }
  }
  if ((m = p.match(/^\/api\/loans\/(\d{1,12})$/)) && M === 'GET') {
    const l = ownLoan(ctx, a, m[1])
    return send(res, 200, { loan: loanView(ctx, l) }), true
  }
  if ((m = p.match(/^\/api\/loans\/(\d{1,12})$/)) && M === 'PATCH') {
    const l = ownLoan(ctx, a, m[1])
    const b = await jsonBody(req)
    if (typeof b.remind !== 'boolean') throw bad('remind ต้องเป็น true/false')
    return done(ctx, res, remindLoan(ctx, a, l.id, { remind: b.remind }))
  }
  if ((m = p.match(/^\/api\/loans\/(\d{1,12})\/snooze$/)) && M === 'POST') {
    return done(ctx, res, remindLoan(ctx, a, ownLoan(ctx, a, m[1]).id, { snooze: true }))
  }
  // QR สร้างสดทุกครั้ง (ไม่เก็บไฟล์) · เข้าพร้อมเพย์ของผู้ให้ยืม
  if ((m = p.match(/^\/api\/loans\/(\d{1,12})\/qr\.png$/)) && M === 'GET') {
    const l = ownLoan(ctx, a, m[1])
    const to = a.members.find((x) => x.id === l.lender)
    const amt = l.status === 'active' ? loanQrAmount(ctx, l) : 0
    if (!to?.promptpay_id || amt <= 0) throw new HttpError(404, 'ไม่มียอดค้างหรือผู้ให้ยืมยังไม่ได้ตั้งพร้อมเพย์')
    const png = await QRCode.toBuffer(promptpayPayload(to.promptpay_id, amt), { width: 480, margin: 2 })
    return send(res, 200, png, { 'content-type': 'image/png', 'cache-control': 'no-store' }), true
  }
  if ((m = p.match(/^\/api\/loans\/(\d{1,12})\/(confirm|reject|cancel|forgive)$/)) && M === 'POST') {
    const l = ownLoan(ctx, a, m[1])
    const op = m[2]
    return done(ctx, res, op === 'confirm' || op === 'reject' ? answerLoan(ctx, a, l.id, op === 'confirm') : endLoan(ctx, a, l.id, op as 'cancel' | 'forgive'))
  }
  if ((m = p.match(/^\/api\/loans\/(\d{1,12})\/payments$/)) && M === 'POST') {
    const l = ownLoan(ctx, a, m[1])
    const b = await jsonBody(req)
    const paidAt = b.paid_on === undefined ? new Date(ctx.now()).toISOString() : new Date(Date.parse(`${date(b.paid_on, 'paid_on')}T12:00:00+07:00`)).toISOString()
    return done(ctx, res, await manualPayment(ctx, a, l.id, amount(b.amount), paidAt), 201)
  }
  if ((m = p.match(/^\/api\/loans\/(\d{1,12})\/payments\/(\d{1,12})(\/confirm)?$/))) {
    const l = ownLoan(ctx, a, m[1])
    const pay = ctx.repo.loanPayment(Number(m[2]))
    if (!pay || pay.loan_id !== l.id || pay.status === 'deleted') throw new HttpError(404, 'ไม่พบค่าผ่อน')
    const at = new Date(ctx.now()).toISOString()
    if (m[3] && M === 'POST') {
      if (a.member.id !== l.lender) throw new HttpError(403, 'ผู้ให้ยืมเท่านั้นที่ยืนยันได้')
      if (pay.status === 'pending') ctx.repo.confirmLoanPayment(pay.id, a.member.id, at)
      return send(res, 200, { loan: loanView(ctx, ctx.repo.loan(l.id)!) }), true
    }
    if (!m[3] && M === 'DELETE') {
      // ลบได้: ผู้ให้ยืม หรือคนที่บันทึกรายการที่ยังรอยืนยัน
      if (a.member.id !== l.lender && !(pay.status === 'pending' && pay.created_by === a.member.id)) throw new HttpError(403, 'ผู้ให้ยืมเท่านั้นที่ลบค่าผ่อนได้')
      ctx.repo.deleteLoanPayment(pay.id, a.member.id, at)
      return send(res, 200, { loan: loanView(ctx, ctx.repo.loan(l.id)!) }), true
    }
  }
  throw new HttpError(404, 'ไม่พบ')
}
