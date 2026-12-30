// B27: การ์ดติดตามหนี้รายเดือนของบัญชียืมสะสม · เรียกในรอบ job:summary
import type { Ctx } from '../app.ts'
import type { Debt } from '../db/repo.ts'
import { balanceText, debtLink } from '../debt.ts'
import { debtBalance, monthsLeft, periodSummary, remindCycle } from '../domain/debt.js'
import { addDays, bangkokTime } from '../domain/time.js'
import type { Message } from '../line/client.ts'
import { thaiDate } from '../line/flex.ts'
import { bahtShort, loanToday } from '../loan.ts'
import { log } from '../log.ts'
import { REMIND_AFTER } from './loanReminders.ts'

const row = (label: string, value: string, bold = false) => ({
  type: 'box', layout: 'horizontal', contents: [
    { type: 'text', text: label, size: 'sm', color: '#6B6459', flex: 3 },
    { type: 'text', text: value, size: bold ? 'lg' : 'sm', weight: bold ? 'bold' : 'regular', align: 'end', flex: 4 },
  ],
})

/** รอบ [from, due) เพื่อให้ "ยกมา" ของเดือนหน้า = "คงเหลือ" ของเดือนนี้ · now = ยอดสดตอนส่ง */
export function monthlyCard(ctx: Ctx, d: Debt, from: string, due: string, p: ReturnType<typeof periodSummary>, now: number): Message {
  const left = monthsLeft(now, d.target_satang)
  return {
    type: 'flex', altText: `บัญชียืมสะสม: ${balanceText(now)}`,
    contents: {
      type: 'bubble', size: 'kilo',
      body: { type: 'box', layout: 'vertical', spacing: 'sm', contents: [
        { type: 'text', text: `บัญชียืมสะสม · ${thaiDate(from)} – ${thaiDate(addDays(due, -1))}`, weight: 'bold', size: 'sm', color: '#2E7D4F', wrap: true },
        row('ยกมา', bahtShort(p.opening)),
        row('ยืมเพิ่ม', `+${bahtShort(p.borrowed)} (${p.borrowed_count} รายการ)`),
        row('คืนตามรายการ', `−${bahtShort(p.repaid_items)} (${p.repaid_items_count} ครั้ง)`),
        row('คืนเป็นก้อน', `−${bahtShort(p.repaid - p.repaid_items)} (${p.repaid_count - p.repaid_items_count} ครั้ง)`),
        { type: 'separator', margin: 'md' },
        row(p.closing < 0 ? 'คืนเกิน' : 'คงเหลือ', bahtShort(Math.abs(p.closing)), true),
        ...(now !== p.closing ? [{ type: 'text', text: `มีรายการหลังรอบนี้ · ตอนนี้${balanceText(now)}`, size: 'sm', wrap: true }] : []),
        ...(left ? [{ type: 'text', text: `เป้าเดือนนี้ ${bahtShort(Math.min(d.target_satang!, now))} · อีกประมาณ ${left} เดือนหมด`, size: 'sm', wrap: true }] : []),
        ...(now > 0 ? [{ type: 'text', text: 'คืนเท่าไรก็ได้ โอนแล้วส่งสลิปในกลุ่มนี้', size: 'xs', color: '#6B6459', wrap: true }] : []),
      ] },
      ...(debtLink(ctx, d.id).length ? { footer: { type: 'box', layout: 'vertical', contents: debtLink(ctx, d.id, now > 0 ? 'QR โอน / ดูรายการ' : 'ดูรายการ') } } : {}),
    },
  }
}

/** ส่งเมื่อถึงวันสรุปของรอบที่ยังไม่ส่ง (เครื่องหลับ = ส่งเมื่อตื่น) · จด last_remind หลัง push สำเร็จ */
async function remindDebt(ctx: Ctx, d: Debt) {
  const { due, from } = remindCycle(loanToday(ctx), d.remind_day)
  if (!d.remind || (d.last_remind ?? '') >= due) return false
  const rows = ctx.repo.debtEntries(d.id)
  const p = periodSummary(rows, from, due)
  const now = debtBalance(rows)
  const quiet = now === 0 && p.closing === 0 && !p.borrowed_count && !p.repaid_count
  if (!quiet) await ctx.line.push(ctx.repo.couple(d.couple_id)!.line_group_id, [monthlyCard(ctx, d, from, due, p, now)])
  ctx.repo.updateDebt(d.id, { last_remind: due }, null, 'remind')
  return !quiet
}

export async function runDebtReminders(ctx: Ctx) {
  let sent = 0
  if (bangkokTime(ctx.now()) < REMIND_AFTER) return { sent }
  for (const d of ctx.repo.activeDebts()) {
    try {
      if (await remindDebt(ctx, d)) sent++
    } catch (e) {
      log.error('debt_reminder_error', { debt: d.id, message: (e as Error).message })
    }
  }
  return { sent }
}
