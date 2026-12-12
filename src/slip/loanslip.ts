// B23: สลิปโอนให้กันเองระหว่างหนี้ active → เคลียร์ยอดหารกัน / ค่าผ่อน / ทั้งสอง / ถาม
// บันทึกก่อน แก้ทีหลัง: ปุ่มแก้อยู่บน Flex card (ไม่ใช่ quick reply ที่หายเมื่อมีข้อความใหม่)
import type { Ctx } from '../app.ts'
import type { Couple, Loan, LoanPayment, Member, Slip } from '../db/repo.ts'
import { loanState } from '../domain/loan.js'
import type { Message } from '../line/client.ts'
import { appUrl } from '../line/flex.ts'
import { bahtShort, loanToday, loanView } from '../loan.ts'
import { recordSettlement } from '../settle.ts'
import { slipTime, type Classified } from './classify.ts'
import type { SlipAi } from './vision.ts'

type Who = { couple: Couple; member: Member; members: Member[] }
/** slips.rule ของสลิปที่รอเลือก (ข้อ 4) · ระหว่างรอ ignored = 1 */
export const LOAN_ASK = 'loan_ask'

/** หนี้ active ที่สลิปนี้เป็นการโอนทิศผู้ผ่อน → ผู้ให้ยืม (ไม่ดูว่าใครส่งรูป) */
export function loanFor(ctx: Ctx, coupleId: number, c: Classified | null): Loan | undefined {
  if (c?.kind !== 'settlement') return undefined
  const l = ctx.repo.activeLoan(coupleId)
  return l && c.from.id === l.borrower && c.to.id === l.lender ? l : undefined
}
/** โอนทิศกลับ (ผู้ให้ยืม → ผู้ผ่อน) ระหว่างหนี้ active */
export function reverseLoan(ctx: Ctx, coupleId: number, c: Classified | null) {
  if (c?.kind !== 'settlement') return false
  const l = ctx.repo.activeLoan(coupleId)
  return !!l && c.from.id === l.lender && c.to.id === l.borrower
}

/** เวลาบนสลิป (แก้ปีแบบเดียวกับตรวจสลิปเก่า) · อ่านไม่ได้/อนาคต = เวลาที่ส่ง */
export function slipPaidAt(ctx: Ctx, ai: SlipAi | null) {
  const t = ai ? slipTime(ai.datetime, ctx.now()) : NaN
  return new Date(Number.isNaN(t) || t > ctx.now() ? ctx.now() : t).toISOString()
}

/** ยอดหารกันที่ from ค้างอีกฝ่ายตอนนี้ (ยอดสดตาม ledger เหมือน settle เดิม) · ไม่ค้าง = 0 */
export function owedSplit(ctx: Ctx, couple: Couple, from: Member) {
  const ms = ctx.repo.members(couple.id)
  const net = ctx.repo.ledger(couple.id, ctx.repo.dayOf(couple, ctx.now())).net // บวก = คนที่ 2 ค้างคนที่ 1
  return Math.max(0, ms[1].id === from.id ? net : -net)
}

const pb = (label: string, data: string, style = 'secondary') => ({ type: 'button', style, height: 'sm', action: { type: 'postback', label, data, displayText: label } })
const uri = (label: string, link: string | null) => (link ? [{ type: 'button', style: 'link', height: 'sm', action: { type: 'uri', label, uri: link } }] : [])

/** การ์ดข้อความ + ปุ่มแก้ (Flex) */
export function fixCard(title: string, lines: string[], buttons: unknown[], color = '#2E7D4F'): Message {
  return {
    type: 'flex', altText: `${title} ${lines[0] ?? ''}`.slice(0, 400),
    contents: {
      type: 'bubble', size: 'kilo',
      body: { type: 'box', layout: 'vertical', spacing: 'sm', contents: [
        { type: 'text', text: title, weight: 'bold', size: 'sm', color, wrap: true },
        ...lines.map((t) => ({ type: 'text', text: t, size: 'sm', wrap: true })),
      ] },
      footer: { type: 'box', layout: 'vertical', spacing: 'sm', contents: buttons },
    },
  }
}

/** เคลียร์ยอดหารกันระหว่างหนี้ active: ปุ่ม "เป็นค่าผ่อน" (ทิศผู้ผ่อน→ผู้ให้ยืม) หรือ "เงินให้ยืม · ไม่นับ" (ทิศกลับ) */
export function settleCard(text: string, slipId: number, kind: 'loan' | 'reverse'): Message {
  const [head, ...rest] = text.split('\n')
  return fixCard(head, rest, [
    kind === 'loan' ? pb('เป็นค่าผ่อน', `fix:${slipId}:loan`) : pb('เงินให้ยืม · ไม่นับ', `fix:${slipId}:ignore`),
    pb('ไม่ใช่เคลียร์ยอด', `fix:${slipId}:notsettle`),
  ])
}

/** "✓ รับค่าผ่อนงวด N แล้ว · M/count · คงเหลือ" + ดูสลิป / ตารางผ่อน / แก้ */
export function loanPaidCard(ctx: Ctx, slipId: number, pay: LoanPayment, extra: string[] = [], split = false): Message {
  const v = loanView(ctx, ctx.repo.loan(pay.loan_id)!)
  const it = [...v.items].reverse().find((i) => i.pays.includes(pay.id)) ?? v.items[0]
  const lines = [
    ...extra,
    `${bahtShort(pay.amount_satang)}${it.status === 'partial' ? ` · งวดนี้ขาดอีก ${bahtShort(it.missing)}` : ''} · จ่ายแล้ว ${v.paid_count}/${v.count} งวด`,
    v.status === 'closed' ? `ปิดหนี้แล้ว 🎉${v.overpaid ? ` (จ่ายเกิน ${bahtShort(v.overpaid)})` : ''}` : `คงเหลือ ${bahtShort(v.remaining)}`,
  ]
  return fixCard(`✓ รับค่าผ่อนงวด ${it.n} แล้ว`, lines, [
    ...uri('ดูสลิป', appUrl(ctx.cfg.liffId, `/loans/${v.id}/${it.n}`)),
    ...uri('ตารางผ่อน', appUrl(ctx.cfg.liffId, `/loans/${v.id}`)),
    split ? pb('แยกผิด แก้', `fix:${slipId}:split`) : pb('ไม่ใช่ เป็นเคลียร์ยอด', `fix:${slipId}:unloan`),
    pb('ไม่นับ', `fix:${slipId}:ignore`),
  ])
}

/** ข้อ 4: ยอดไม่ตรงอะไรเลย → ไม่นับไว้ก่อน + การ์ดถาม */
export function askCard(ctx: Ctx, who: Who, slip: Slip, l: Loan, amount: number): Message {
  ctx.repo.updateSlip(slip.id, { status: 'done', ignored: 1, rule: LOAN_ASK })
  const borrower = who.members.find((m) => m.id === l.borrower)!
  const owed = owedSplit(ctx, who.couple, borrower)
  const next = loanState(l, ctx.repo.loanPayments(l.id), loanToday(ctx)).next
  return fixCard(`สลิปโอน ${bahtShort(amount)} นับเป็นอะไร?`, [
    `ไม่ตรงยอดหารกัน${owed ? ` (${bahtShort(owed)})` : ''} หรือค่างวด${next ? ` (${bahtShort(next.missing)})` : ''}`,
    'ระหว่างนี้ยังไม่นับ · เลือกทีหลังในแอปได้',
  ], [pb('เคลียร์ยอดหารกัน', `fix:${slip.id}:settle`), pb('ผ่อนบางส่วน', `fix:${slip.id}:loan`), pb('ไม่นับ', `fix:${slip.id}:ignore`)], '#B5651D')
}

export function addSlipPayment(ctx: Ctx, l: Loan, slip: Slip, amount: number, ai: SlipAi | null, actor: number) {
  return ctx.repo.addLoanPayment({ loanId: l.id, amount, paidAt: slipPaidAt(ctx, ai), source: 'slip', slipId: slip.id, createdBy: actor, createdAt: new Date(ctx.now()).toISOString() })
}

/** กติกา 4 ข้อ (บันทึกทันที ยกเว้นข้อ 4) · c = settlement ทิศผู้ผ่อน → ผู้ให้ยืม */
export function loanSlipReply(ctx: Ctx, who: Who, slip: Slip, l: Loan, c: Extract<Classified, { kind: 'settlement' }>, amount: number, ai: SlipAi | null, actor: number): Message[] {
  const owed = owedSplit(ctx, who.couple, c.from)
  const st = loanState(l, ctx.repo.loanPayments(l.id), loanToday(ctx))
  const overdue = st.overdue.reduce((s, i) => s + i.missing, 0)
  // 1. ตรงยอดหารกัน (ชนะเมื่อตรงทั้งคู่)
  if (owed > 0 && amount === owed) return [settleCard(recordSettlement(ctx, who.couple, c.from, c.to, amount, slip.id, actor), slip.id, 'loan')]
  // 2. ตรงยอดค้างงวดเก่าสุด / ค่างวดเต็ม / ค้างทุกงวดรวม / คงเหลือทั้งหมด
  if ([st.next?.missing, l.installment_satang, overdue, st.remaining].some((x) => x && x === amount)) {
    return [loanPaidCard(ctx, slip.id, addSlipPayment(ctx, l, slip, amount, ai, actor))]
  }
  // 3. ค่างวด + ยอดหารกัน → สองรายการจากสลิปเดียว
  if (owed > 0 && amount === l.installment_satang + owed) {
    const text = recordSettlement(ctx, who.couple, c.from, c.to, owed, slip.id, actor)
    const pay = addSlipPayment(ctx, l, slip, l.installment_satang, ai, actor)
    return [loanPaidCard(ctx, slip.id, pay, [`แยกเป็นค่าผ่อน ${bahtShort(l.installment_satang)} + เคลียร์ยอดหารกัน ${bahtShort(owed)}`, text.split('\n').slice(1).join(' ')], true)]
  }
  // 4. ยอดอื่น → ถาม (ไม่นับระหว่างรอ)
  return [askCard(ctx, who, slip, l, amount)]
}
