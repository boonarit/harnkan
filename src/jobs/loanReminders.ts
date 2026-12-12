// B24: เตือนค่างวดในกลุ่ม · เรียกในรอบ job:summary (ทุก 10 นาที) แยกจาก summarizeCouple · ไม่ระบุชื่อคนผ่อน
import type { Ctx } from '../app.ts'
import type { Loan } from '../db/repo.ts'
import { loanState, type Installment } from '../domain/loan.js'
import { addDays, bangkokTime } from '../domain/time.js'
import type { Message } from '../line/client.ts'
import { appUrl, thaiDate } from '../line/flex.ts'
import { bahtShort, loanToday } from '../loan.ts'
import { log } from '../log.ts'
import { LOAN_ASK } from '../slip/loanslip.ts'

export const REMIND_AFTER = '09:00'
type Kind = 'pre' | 'late2' | 'late7'

/** งวดที่ถึงรอบเตือนวันนี้ · D-1 ต้องตรงวัน (พลาด = ทิ้ง) · เลยกำหนด +2 / +7 ส่งเมื่อถึงหรือเลยวันนั้น (+7 มาก่อน → ไม่ส่ง +2 ย้อน) */
export function dueReminders(items: Installment[], today: string, sent: Set<string>) {
  const out: { due: string; kind: Kind }[] = []
  for (const it of items) {
    if (it.status === 'paid') continue
    const key = (k: Kind) => `${it.due}:${k}`
    if (addDays(it.due, -1) === today && !sent.has(key('pre'))) out.push({ due: it.due, kind: 'pre' })
    else if (addDays(it.due, 7) <= today) {
      if (!sent.has(key('late7'))) out.push({ due: it.due, kind: 'late7' })
    } else if (addDays(it.due, 2) <= today && !sent.has(key('late2'))) out.push({ due: it.due, kind: 'late2' })
  }
  return out
}

/** การ์ดเตือนรวมทุกงวดที่ค้าง (+ งวดพรุ่งนี้) · ไม่ระบุชื่อ */
export function reminderCard(ctx: Ctx, l: Loan, items: Installment[], paidCount: number, waiting: number): Message {
  const ns = items.map((i) => i.n)
  const label = ns.length > 1 ? `งวด ${ns[0]}–${ns.at(-1)}` : `งวด ${ns[0]}`
  const total = items.reduce((s, i) => s + i.missing, 0)
  const link = (p: string) => appUrl(ctx.cfg.liffId, p)
  const qr = link(`/loans/${l.id}`)
  return {
    type: 'flex', altText: `${label} ยังไม่มีสลิป · โอนแล้วส่งได้เลย`,
    contents: {
      type: 'bubble', size: 'kilo',
      body: { type: 'box', layout: 'vertical', spacing: 'sm', contents: [
        { type: 'text', text: `${label} ยังไม่มีสลิป · โอนแล้วส่งได้เลย`, weight: 'bold', size: 'sm', color: '#B5651D', wrap: true },
        { type: 'text', text: bahtShort(total), weight: 'bold', size: 'xl' },
        ...items.map((i) => ({ type: 'text', text: `งวด ${i.n} ครบ ${thaiDate(i.due)}${i.status === 'partial' ? ` · ขาดอีก ${bahtShort(i.missing)}` : ''}`, size: 'sm', wrap: true })),
        { type: 'text', text: `${l.title} · จ่ายแล้ว ${paidCount}/${l.count} งวด`, size: 'xs', color: '#6B6459', wrap: true },
        ...(waiting ? [{ type: 'text', text: `มีสลิปรอเลือก ${waiting} ใบ (เคลียร์ยอดหรือค่าผ่อน) · เลือกได้ในแอป`, size: 'xs', color: '#B5651D', wrap: true }] : []),
      ] },
      footer: { type: 'box', layout: 'vertical', spacing: 'sm', contents: [
        ...(qr ? [{ type: 'button', style: 'primary', height: 'sm', action: { type: 'uri', label: 'QR โอน', uri: qr } }] : []),
        { type: 'button', style: 'secondary', height: 'sm', action: { type: 'postback', label: 'เลื่อนงวดนี้', data: `loan:${l.id}:snooze`, displayText: 'เลื่อนงวดนี้' } },
      ] },
    },
  }
}

/** เตือนหนี้เดียว · เขียน loan_reminders หลัง push สำเร็จเท่านั้น */
async function remindLoan(ctx: Ctx, l: Loan) {
  const { repo } = ctx
  const today = loanToday(ctx)
  if (!l.remind || (l.snooze_until && today < l.snooze_until)) return false
  const st = loanState(l, repo.loanPayments(l.id), today)
  const sent = new Set((repo.db.prepare('SELECT due, kind FROM loan_reminders WHERE loan_id = ?').all(l.id) as { due: string; kind: string }[]).map((r) => `${r.due}:${r.kind}`))
  const fire = dueReminders(st.items, today, sent)
  if (!fire.length) return false
  // การ์ดเดียว: ทุกงวดที่เลยกำหนดแล้วยังไม่ครบ + งวดที่ถึงรอบเตือน
  const firing = new Set(fire.map((f) => f.due))
  const items = st.items.filter((i) => i.status !== 'paid' && (i.due <= today || firing.has(i.due)))
  const couple = repo.couple(l.couple_id)!
  const waiting = (repo.db.prepare('SELECT COUNT(*) AS n FROM slips WHERE couple_id = ? AND rule = ? AND ignored = 1').get(l.couple_id, LOAN_ASK) as { n: number }).n
  await ctx.line.push(couple.line_group_id, [reminderCard(ctx, l, items, st.paid_count, waiting)])
  const ins = repo.db.prepare('INSERT OR IGNORE INTO loan_reminders (loan_id, due, kind, sent_at) VALUES (?, ?, ?, ?)')
  for (const f of fire) ins.run(l.id, f.due, f.kind, new Date(ctx.now()).toISOString())
  log.info('loan_reminder', { couple: l.couple_id, loan: l.id, items: items.length, kinds: fire.map((f) => f.kind).join(',') })
  return true
}

/** ทุกหนี้ active · ก่อน 09:00 ไม่ส่ง · หนี้หนึ่งล้มไม่กระทบหนี้อื่น */
export async function runLoanReminders(ctx: Ctx) {
  if (bangkokTime(ctx.now()) < REMIND_AFTER) return { sent: 0 }
  let sent = 0
  const loans = ctx.repo.db.prepare("SELECT * FROM loans WHERE status = 'active' ORDER BY id").all() as Loan[]
  for (const l of loans) {
    try {
      if (await remindLoan(ctx, l)) sent++
    } catch (e) {
      log.error('loan_reminder_error', { loan: l.id, message: (e as Error).message })
    }
  }
  return { sent }
}
