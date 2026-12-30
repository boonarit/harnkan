// @ts-check
// บัญชียืมสะสม (B25): ยอดวิ่ง + สรุปตามรอบเดือน · ใช้ร่วม server / mini app / เดโม
import { addDays, bangkokDate } from './time.js'

/** @typedef {{ id: number, kind: string, amount_satang: number, occurred_at: string, status: string }} EntryRow */

/** ยืม/ยกมา = บวก · คืน = ลบ @param {{ kind: string, amount_satang: number }} e */
export const signed = (e) => (e.kind === 'repay' ? -e.amount_satang : e.amount_satang)

/** ยอดคงเหลือ (เฉพาะ active) · ติดลบ = คืนเกิน @param {EntryRow[]} entries */
export const debtBalance = (entries) => entries.reduce((s, e) => (e.status === 'active' ? s + signed(e) : s), 0)

/** วันเตือนของเดือน YYYY-MM · วันที่ 29–31 ในเดือนที่สั้นกว่า = วันสุดท้าย @param {string} month @param {number} day */
export function dueIn(month, day) {
  const [y, m] = month.split('-').map(Number)
  return `${month}-${String(Math.min(day, new Date(Date.UTC(y, m, 0)).getUTCDate())).padStart(2, '0')}`
}

/** เดือนก่อนหน้า @param {string} month YYYY-MM */
const prevMonth = (month) => addDays(`${month}-01`, -1).slice(0, 7)

/** รอบเตือนล่าสุดที่ถึงแล้ว (due) และรอบก่อนหน้า (from) @param {string} today YYYY-MM-DD @param {number} day */
export function remindCycle(today, day) {
  const month = today.slice(0, 7)
  const m = dueIn(month, day) <= today ? month : prevMonth(month)
  return { due: dueIn(m, day), from: dueIn(prevMonth(m), day) }
}

/**
 * ยกมา / ยืมเพิ่ม / คืนแล้ว / คงเหลือ ของช่วง [from, to) (วันที่ไทย · ไม่ใส่ to = ถึงตอนนี้) · ยอดยกมาตอนเปิดบัญชีนับเป็น "ยกมา" เสมอ
 * @param {EntryRow[]} entries @param {string} from YYYY-MM-DD @param {string} [to] YYYY-MM-DD
 */
export function periodSummary(entries, from, to) {
  const out = { opening: 0, borrowed: 0, borrowed_count: 0, repaid: 0, repaid_count: 0, closing: 0 }
  for (const e of entries) {
    const day = bangkokDate(Date.parse(e.occurred_at))
    if (e.status !== 'active' || (to && day >= to && e.kind !== 'opening')) continue
    if (e.kind === 'opening' || day < from) out.opening += signed(e)
    else if (e.kind === 'borrow') (out.borrowed += e.amount_satang), out.borrowed_count++
    else (out.repaid += e.amount_satang), out.repaid_count++
  }
  out.closing = out.opening + out.borrowed - out.repaid
  return out
}

/** คืนตามเป้าทุกเดือน (ไม่ยืมเพิ่ม) อีกกี่เดือนหมด · ไม่มีเป้าหรือไม่มียอด = null @param {number} balance @param {number | null} target */
export const monthsLeft = (balance, target) => (target && balance > 0 ? Math.ceil(balance / target) : null)

/**
 * JSON ของบัญชี (รูปเดียวกันทั้ง /api/debts และเดโม) · entries เรียงใหม่สุดก่อน · balance = ยอดหลังรายการนั้น (null = ไม่นับ)
 * @param {any} d แถว debts @param {any[]} rows แถว debt_entries ทุกสถานะ @param {string} today
 */
export function debtJson(d, rows, today) {
  // ยอดยกมาเป็นรายการแรกเสมอ แม้จดรายการย้อนหลังก่อนวันเปิดบัญชี
  const sorted = [...rows].sort((a, b) => Number(b.kind === 'opening') - Number(a.kind === 'opening') || a.occurred_at.localeCompare(b.occurred_at) || a.id - b.id)
  let run = 0
  const entries = sorted.map((e) => ({
    id: e.id, kind: e.kind, amount: e.amount_satang, note: e.note, date: bangkokDate(Date.parse(e.occurred_at)), slip_id: e.slip_id, status: e.status,
    created_by: e.created_by, deleted_by: e.deleted_by, balance: e.status === 'active' ? (run += signed(e)) : null,
  })).reverse()
  const balance = debtBalance(rows)
  const { due: from } = remindCycle(today, d.remind_day) // รอบปัจจุบัน = ตั้งแต่วันสรุปล่าสุด
  return {
    id: d.id, lender: d.lender, borrower: d.borrower, status: d.status, created_by: d.created_by, remind: !!d.remind, remind_day: d.remind_day,
    target: d.target_satang, balance, months_left: monthsLeft(balance, d.target_satang), period_from: from, period: periodSummary(rows, from), entries,
  }
}
