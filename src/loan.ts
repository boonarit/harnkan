// หนี้ผ่อน (B22): สร้าง · ยืนยันสองฝ่าย · ยกเลิก/ยกหนี้ · จ่ายไม่มีสลิป · การ์ดในกลุ่ม · คำสั่ง "ผ่อน"
import type { Ctx } from './app.ts'
import type { Couple, Loan, Member } from './db/repo.ts'
import { dueIso, loanJson, loanVisible } from './domain/loan.js'
import { formatBaht } from './domain/money.js'
import { addDays, bangkokDate } from './domain/time.js'
import type { Message } from './line/client.ts'
import { appButton, appUrl, thaiDate } from './line/flex.ts'
import type { LineEvent } from './line/router.ts'
import { log } from './log.ts'

type Who = { couple: Couple; member: Member; members: Member[] }
export type LoanResult = { ok: true; loan: Loan; text: string } | { ok: false; status: number; text: string }

/** ฿12,000 (ตัด .00) */
export const bahtShort = (s: number) => formatBaht(s).replace(/\.00$/, '')
export const loanToday = (ctx: Ctx) => bangkokDate(ctx.now())
const nowIso = (ctx: Ctx) => new Date(ctx.now()).toISOString()
const nameOf = (members: Member[], id: number) => members.find((m) => m.id === id)?.display_name ?? '?'

/** แจ้งกลุ่มหลังบันทึกลง DB แล้ว · ส่งไม่สำเร็จ = จด log ไม่ throw (แอปได้ 500 แล้วกดซ้ำ = รายการซ้ำ) · คืนข้อความต่อท้ายให้คนกดรู้ */
export async function tellGroup(ctx: Ctx, couple: Couple, messages: Message[]) {
  try {
    await ctx.line.push(couple.line_group_id, messages)
    return ''
  } catch (e) {
    log.error('group_push_failed', { couple: couple.id, message: (e as Error).message })
    return ' · แต่แจ้งในกลุ่มไม่สำเร็จ บอกอีกฝ่ายเองนะ'
  }
}

export function loanView(ctx: Ctx, l: Loan) {
  return loanJson(l, ctx.repo.loanPayments(l.id, ['active', 'pending']), loanToday(ctx))
}
/** รายการที่แอปแสดง: ไม่รวมที่ยกเลิก/ปฏิเสธ และ draft หมดอายุ */
export function visibleLoans(ctx: Ctx, coupleId: number) {
  return ctx.repo.loansOf(coupleId).filter((l) => l.status !== 'cancelled' && loanVisible(l, ctx.now()))
}

export type NewLoan = { title: string; lender: number; principal: number; installment: number; count: number; firstDue: string; priorCount: number }

/** สร้าง draft (ผ่านฟอร์มในแอปเท่านั้น) + push การ์ดให้อีกฝ่ายกดยืนยันในกลุ่ม */
export async function createLoan(ctx: Ctx, who: Who, n: NewLoan): Promise<LoanResult> {
  const { repo } = ctx
  if (repo.activeLoan(who.couple.id)) return { ok: false, status: 409, text: 'มีรายการผ่อนที่ใช้อยู่แล้ว (รุ่นนี้มีได้ทีละ 1 รายการ)' }
  const borrower = who.members.find((m) => m.id !== n.lender)!
  const loan = repo.tx(() => {
    const l = repo.createLoan({ coupleId: who.couple.id, lender: n.lender, borrower: borrower.id, title: n.title, principal: n.principal, installment: n.installment, count: n.count, firstDue: n.firstDue, createdBy: who.member.id, createdAt: nowIso(ctx) })
    // "จ่ายไปแล้ว N งวด" นับเมื่ออีกฝ่ายยืนยันการ์ด (การ์ดแสดงจำนวนนี้)
    if (n.priorCount > 0) repo.addLoanPayment({ loanId: l.id, amount: n.priorCount * n.installment, paidAt: dueIso(n.firstDue, n.priorCount), source: 'prior', createdBy: who.member.id, createdAt: nowIso(ctx) })
    return l
  })
  await tellGroup(ctx, who.couple, [loanCreatedCard(ctx, loan, who.members, n.priorCount)])
  return { ok: true, loan, text: 'สร้างแล้ว รออีกฝ่ายกดยืนยันในกลุ่ม' }
}

/** การ์ด "เอ ให้ บี ยืม ฿12,000 · ผ่อน 6 × ฿2,100 · รวม ฿12,600 · จ่ายแล้ว N งวด" + ยืนยัน / ไม่ถูกต้อง */
export function loanCreatedCard(ctx: Ctx, l: Loan, members: Member[], prior = 0): Message {
  const confirmer = nameOf(members, members.find((m) => m.id !== l.created_by)!.id)
  const line1 = `${nameOf(members, l.lender)} ให้ ${nameOf(members, l.borrower)} ยืม ${bahtShort(l.principal_satang)}`
  const line2 = `ผ่อน ${l.count} × ${bahtShort(l.installment_satang)} · รวม ${bahtShort(l.installment_satang * l.count)} · จ่ายแล้ว ${prior} งวด`
  const link = appUrl(ctx.cfg.liffId, `/loans/${l.id}`)
  const btn = (label: string, data: string, style: string) => ({ type: 'button', style, height: 'sm', action: { type: 'postback', label, data, displayText: label } })
  return {
    type: 'flex', altText: `รายการผ่อนใหม่: ${line1} รอ${confirmer}ยืนยัน`,
    contents: {
      type: 'bubble', size: 'kilo',
      body: { type: 'box', layout: 'vertical', spacing: 'sm', contents: [
        { type: 'text', text: `รายการผ่อนใหม่ · ${l.title}`, weight: 'bold', size: 'sm', color: '#2E7D4F', wrap: true },
        { type: 'text', text: line1, weight: 'bold', size: 'md', wrap: true },
        { type: 'text', text: line2, size: 'sm', wrap: true },
        { type: 'text', text: `งวดแรก ${thaiDate(l.first_due)} · ครบทุกวันที่ ${Number(l.first_due.slice(8))}`, size: 'xs', color: '#6B6459', wrap: true },
        { type: 'text', text: `รอ${confirmer}กดยืนยัน (ยังไม่เตือน ไม่จับคู่สลิปจนกว่าจะยืนยัน)`, size: 'xs', color: '#6B6459', wrap: true },
      ] },
      footer: { type: 'box', layout: 'vertical', spacing: 'sm', contents: [
        btn('ยืนยัน', `loan:${l.id}:ok`, 'primary'), btn('ไม่ถูกต้อง', `loan:${l.id}:no`, 'secondary'), ...(link ? [appButton(link, 'ดูในแอป')] : []),
      ] },
    },
  }
}

/** ยืนยัน/ปฏิเสธ draft · คนยืนยัน = อีกฝ่ายของคนสร้าง · กดซ้ำได้ผลเดิม */
export function answerLoan(ctx: Ctx, who: Who, loanId: number, yes: boolean): LoanResult {
  const { repo } = ctx
  const l = repo.loan(loanId)
  if (!l || l.couple_id !== who.couple.id) return { ok: false, status: 404, text: 'ไม่พบรายการผ่อนนี้' }
  if (l.status === 'active' || l.status === 'closed') return yes ? { ok: true, loan: l, text: 'ยืนยันไปแล้ว ✓' } : { ok: false, status: 409, text: 'รายการนี้ยืนยันไปแล้ว · ยกเลิกได้ในแอป (ผู้ให้ยืม)' }
  if (l.status === 'cancelled') return yes ? { ok: false, status: 409, text: 'รายการนี้ถูกยกเลิกไปแล้ว' } : { ok: true, loan: l, text: 'ยกเลิกไปแล้ว' }
  if (!loanVisible(l, ctx.now())) return { ok: false, status: 409, text: 'รายการนี้หมดเวลายืนยันแล้ว (7 วัน) สร้างใหม่ในแอปได้' }
  if (who.member.id === l.created_by) return { ok: false, status: 403, text: `รอ${nameOf(who.members, who.members.find((m) => m.id !== l.created_by)!.id)}กดยืนยัน (คนสร้างยืนยันเองไม่ได้)` }
  if (!yes) {
    const after = repo.updateLoan(l.id, { status: 'cancelled', cancelled_at: nowIso(ctx) }, who.member.id, 'reject')
    return { ok: true, loan: after, text: 'โอเค ไม่บันทึกรายการผ่อนนี้ · สร้างใหม่ให้ถูกได้ในแอป' }
  }
  if (repo.activeLoan(who.couple.id)) return { ok: false, status: 409, text: 'มีรายการผ่อนที่ใช้อยู่แล้ว (รุ่นนี้มีได้ทีละ 1 รายการ)' }
  const after = repo.updateLoan(l.id, { status: 'active', confirmed_at: nowIso(ctx) }, who.member.id, 'confirm')
  const v = loanView(ctx, after)
  return { ok: true, loan: after, text: `✓ เริ่มติดตามผ่อนแล้ว · ${v.paid_count}/${v.count} งวด · คงเหลือ ${bahtShort(v.remaining)}` }
}

/** ยกเลิก (draft/active) หรือยกหนี้ที่เหลือ (active → closed) · ผู้ให้ยืมเท่านั้น */
export function endLoan(ctx: Ctx, who: Who, loanId: number, how: 'cancel' | 'forgive'): LoanResult {
  const l = ctx.repo.loan(loanId)
  if (!l || l.couple_id !== who.couple.id) return { ok: false, status: 404, text: 'ไม่พบรายการผ่อนนี้' }
  if (who.member.id !== l.lender) return { ok: false, status: 403, text: 'ผู้ให้ยืมเท่านั้นที่ยกเลิกหรือยกหนี้ได้' }
  if (how === 'cancel') {
    if (l.status !== 'draft' && l.status !== 'active') return { ok: false, status: 409, text: 'รายการนี้จบไปแล้ว' }
    return { ok: true, loan: ctx.repo.updateLoan(l.id, { status: 'cancelled', cancelled_at: nowIso(ctx) }, who.member.id, 'cancel'), text: 'ยกเลิกรายการผ่อนแล้ว' }
  }
  if (l.status !== 'active') return { ok: false, status: 409, text: 'ยกหนี้ได้เฉพาะรายการที่กำลังผ่อน' }
  const left = loanView(ctx, l).remaining
  return { ok: true, loan: ctx.repo.updateLoan(l.id, { status: 'closed', closed_at: nowIso(ctx), forgiven_at: nowIso(ctx) }, who.member.id, 'forgive'), text: `ยกหนี้ที่เหลือ ${bahtShort(left)} แล้ว` }
}

/** จ่ายไม่มีสลิป: ผู้ให้ยืมบันทึก = นับทันที · ผู้ผ่อนบันทึก = รอผู้ให้ยืมยืนยัน (แจ้งกลุ่ม) */
export async function manualPayment(ctx: Ctx, who: Who, loanId: number, amount: number, paidAt: string): Promise<LoanResult> {
  const l = ctx.repo.loan(loanId)
  if (!l || l.couple_id !== who.couple.id) return { ok: false, status: 404, text: 'ไม่พบรายการผ่อนนี้' }
  if (l.status !== 'active') return { ok: false, status: 409, text: 'บันทึกจ่ายได้เฉพาะรายการที่กำลังผ่อน' }
  const lender = who.member.id === l.lender
  ctx.repo.addLoanPayment({ loanId: l.id, amount, paidAt, source: 'manual', createdBy: who.member.id, status: lender ? 'active' : 'pending', createdAt: nowIso(ctx) })
  if (!lender) {
    const link = appUrl(ctx.cfg.liffId, `/loans/${l.id}`)
    await tellGroup(ctx, who.couple, [{ type: 'text', text: `มีค่าผ่อน ${bahtShort(amount)} (ไม่มีสลิป) รอ${nameOf(who.members, l.lender)}ยืนยันในแอป${link ? `\n${link}` : ''}` }])
  }
  return { ok: true, loan: ctx.repo.loan(l.id)!, text: lender ? 'บันทึกแล้ว' : 'บันทึกแล้ว รอผู้ให้ยืมยืนยัน' }
}

/** คำสั่ง "ผ่อน": การ์ดสถานะ + ลิงก์แอป · ไม่มีหนี้ = ลิงก์ไปฟอร์ม */
export function loanStatusMessage(ctx: Ctx, who: Who): Message {
  const l = ctx.repo.activeLoan(who.couple.id) ?? visibleLoans(ctx, who.couple.id).find((x) => x.status === 'draft')
  if (!l) {
    const link = appUrl(ctx.cfg.liffId, '/loans/new')
    return { type: 'text', text: `ยังไม่มีรายการผ่อน · เพิ่มได้ในแอป${link ? `\n${link}` : ' (ตั้งค่า → เพิ่มรายการผ่อน)'}` }
  }
  const v = loanView(ctx, l)
  const lines = l.status === 'draft'
    ? [`รอ${nameOf(who.members, who.members.find((m) => m.id !== l.created_by)!.id)}กดยืนยัน`]
    : [
        `จ่ายแล้ว ${v.paid_count}/${v.count} งวด · คงเหลือ ${bahtShort(v.remaining)}`,
        ...(v.next ? [`งวด ${v.next.n} ครบ ${thaiDate(v.next.due)} · ${v.next.status === 'partial' ? `ขาดอีก ${bahtShort(v.next.missing)}` : bahtShort(v.next.amount)}`] : []),
      ]
  const link = appUrl(ctx.cfg.liffId, `/loans/${l.id}`)
  return {
    type: 'flex', altText: `ผ่อน ${l.title}: ${lines[0]}`,
    contents: {
      type: 'bubble', size: 'kilo',
      body: { type: 'box', layout: 'vertical', spacing: 'sm', contents: [
        { type: 'text', text: `ผ่อน · ${l.title}`, weight: 'bold', size: 'sm', color: '#2E7D4F', wrap: true },
        { type: 'text', text: `${nameOf(who.members, l.lender)} ให้ ${nameOf(who.members, l.borrower)} ยืม ${bahtShort(l.principal_satang)}`, size: 'sm', wrap: true },
        ...lines.map((t) => ({ type: 'text', text: t, size: 'sm', wrap: true })),
      ] },
      ...(link ? { footer: { type: 'box', layout: 'vertical', contents: [appButton(link, 'ตารางผ่อน')] } } : {}),
    },
  }
}

/** B24: เลื่อนเตือน 7 วัน / เปิด-ปิดเตือน · ผู้ให้ยืมเท่านั้น (คนผ่อนปิดเตือนตัวเองไม่ได้) */
export const SNOOZE_DAYS = 7
export function remindLoan(ctx: Ctx, who: Who, loanId: number, patch: { snooze: true } | { remind: boolean }): LoanResult {
  const l = ctx.repo.loan(loanId)
  if (!l || l.couple_id !== who.couple.id) return { ok: false, status: 404, text: 'ไม่พบรายการผ่อนนี้' }
  if (who.member.id !== l.lender) return { ok: false, status: 403, text: 'ผู้ให้ยืมเท่านั้นที่เลื่อนหรือปิดการเตือนได้' }
  if (l.status !== 'active') return { ok: false, status: 409, text: 'ตั้งการเตือนได้เฉพาะรายการที่กำลังผ่อน' }
  if ('snooze' in patch) {
    const until = addDays(loanToday(ctx), SNOOZE_DAYS)
    return { ok: true, loan: ctx.repo.updateLoan(l.id, { snooze_until: until }, who.member.id, 'snooze'), text: `เลื่อนเตือนถึง ${thaiDate(until)} แล้ว` }
  }
  return { ok: true, loan: ctx.repo.updateLoan(l.id, { remind: patch.remind ? 1 : 0 }, who.member.id, 'remind'), text: patch.remind ? 'เปิดเตือนแล้ว' : 'ปิดเตือนแล้ว' }
}

/** ยอดของ QR โอนค่างวด: งวดที่เลยกำหนดยังไม่ครบรวมกัน · ไม่มีค้าง = งวดถัดไปที่ยังขาด */
export function loanQrAmount(ctx: Ctx, l: Loan) {
  const v = loanView(ctx, l)
  const today = loanToday(ctx)
  const late = v.items.filter((i) => i.status !== 'paid' && i.due <= today).reduce((s, i) => s + i.missing, 0)
  return late || (v.next?.missing ?? 0)
}

/** postback loan:<id>:ok|no|snooze · คืน true ถ้าจัดการแล้ว */
export async function onLoanPostback(ctx: Ctx, ev: LineEvent, who: Who, data: string) {
  const m = data.match(/^loan:(\d{1,12}):(ok|no|snooze)$/)
  if (!m) return false
  const r = m[2] === 'snooze' ? remindLoan(ctx, who, Number(m[1]), { snooze: true }) : answerLoan(ctx, who, Number(m[1]), m[2] === 'ok')
  if (ev.replyToken) await ctx.line.reply(ev.replyToken, [{ type: 'text', text: r.text }])
  return true
}
