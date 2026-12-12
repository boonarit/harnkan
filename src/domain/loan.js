// @ts-check
// หนี้ผ่อน (B21): ตารางงวดตามวันที่ปฏิทิน + ไล่จ่ายตามลำดับงวด · ใช้ร่วม server / mini app / เดโม
import { bangkokDate } from './time.js'

/** วันที่ draft ที่ไม่ได้ยืนยันหายไปจากแอป */
export const DRAFT_DAYS = 7

/** @param {number} y @param {number} m 1–12 */
const daysIn = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate()

/**
 * วันครบกำหนดทุกงวด: วันของ first_due ทุกเดือน · 29–31 ในเดือนที่สั้นกว่า = วันสุดท้ายของเดือน
 * @param {string} firstDue YYYY-MM-DD @param {number} count
 * @returns {string[]}
 */
export function schedule(firstDue, count) {
  const [y, m, d] = firstDue.split('-').map(Number)
  const out = []
  for (let i = 0; i < count; i++) {
    const yy = y + Math.floor((m - 1 + i) / 12)
    const mm = ((m - 1 + i) % 12) + 1
    out.push(`${yy}-${String(mm).padStart(2, '0')}-${String(Math.min(d, daysIn(yy, mm))).padStart(2, '0')}`)
  }
  return out
}

/**
 * @typedef {{ installment_satang: number, count: number, first_due: string }} LoanTerms
 * @typedef {{ amount_satang: number, paid_at: string, id?: number }} LoanPay
 * @typedef {{ n: number, due: string, amount: number, paid: number, missing: number,
 *   status: 'paid' | 'partial' | 'due' | 'late' | 'upcoming', paid_on: string | null, pays: number[] }} Installment
 */

/**
 * ไล่จ่ายตามลำดับงวด (เรียงตาม paid_at แล้ว id): ขาด = partial · เกิน = หักงวดถัดไป · เกินยอดรวม = overpaid
 * paid_on = วันที่ (เวลาไทย) ของ payment ที่ทำให้งวดนั้นครบ → แสดง "จ่าย 8 มี.ค." ไม่ติดป้ายช้าถาวร
 * @param {LoanTerms} loan @param {LoanPay[]} payments เฉพาะที่นับ (active) @param {string} today YYYY-MM-DD
 */
export function loanState(loan, payments, today) {
  const dues = schedule(loan.first_due, loan.count)
  const total = loan.installment_satang * loan.count
  const sorted = [...payments].sort((a, b) => a.paid_at.localeCompare(b.paid_at) || (a.id ?? 0) - (b.id ?? 0))
  /** @type {Installment[]} */
  const items = dues.map((due, i) => ({ n: i + 1, due, amount: loan.installment_satang, paid: 0, missing: loan.installment_satang, status: 'upcoming', paid_on: null, pays: [] }))
  let k = 0
  for (const p of sorted) {
    let left = p.amount_satang
    while (left > 0 && k < items.length) {
      const it = items[k]
      const take = Math.min(left, it.amount - it.paid)
      it.paid += take
      left -= take
      if (take > 0 && p.id !== undefined) it.pays.push(p.id)
      if (it.paid === it.amount) {
        it.paid_on = bangkokDate(Date.parse(p.paid_at))
        k++
      }
    }
  }
  let current = false
  for (const it of items) {
    it.missing = it.amount - it.paid
    if (it.paid === it.amount) it.status = 'paid'
    else if (it.paid > 0) it.status = 'partial'
    else if (it.due < today) it.status = 'late'
    else if (!current) it.status = 'due'
    if (it.status !== 'paid' && it.due >= today) current = true
  }
  const paid = sorted.reduce((s, p) => s + p.amount_satang, 0)
  const next = items.find((it) => it.status !== 'paid') ?? null
  return {
    items, total, paid, remaining: Math.max(0, total - paid), overpaid: Math.max(0, paid - total), complete: paid >= total,
    paid_count: items.filter((it) => it.status === 'paid').length, next,
    /** งวดที่ครบกำหนดแล้ว (ถึงวันนี้) แต่ยังไม่ครบ */
    overdue: items.filter((it) => it.status !== 'paid' && it.due <= today),
  }
}

/**
 * JSON ของหนี้หนึ่งก้อน (รูปเดียวกันทั้ง /api/loans และเดโม) · payments: ทุกแถวที่ไม่ใช่ deleted (pending ไม่นับยอด)
 * @param {any} l แถว loans @param {any[]} payments แถว loan_payments @param {string} today YYYY-MM-DD เวลาไทย
 */
export function loanJson(l, payments, today) {
  const active = payments.filter((p) => p.status === 'active')
  const st = loanState(l, active, today)
  return {
    id: l.id, title: l.title, lender: l.lender, borrower: l.borrower, principal: l.principal_satang, installment: l.installment_satang,
    count: l.count, first_due: l.first_due, status: l.status, created_by: l.created_by, created_at: l.created_at,
    confirmed_at: l.confirmed_at, closed_at: l.closed_at, cancelled_at: l.cancelled_at, forgiven: !!l.forgiven_at, remind: !!l.remind, snooze_until: l.snooze_until ?? null,
    total: st.total, paid: st.paid, remaining: st.remaining, overpaid: st.overpaid, paid_count: st.paid_count, next: st.next, items: st.items,
    payments: payments.map((p) => ({ id: p.id, amount: p.amount_satang, paid_at: p.paid_at, source: p.source, status: p.status, slip_id: p.slip_id, created_by: p.created_by })),
  }
}

/** draft ที่สร้างเกิน DRAFT_DAYS วันโดยไม่มีใครยืนยัน = ไม่แสดง (ตรวจตอนอ่าน) @param {{ status: string, created_at: string }} l @param {number} now ms */
export const loanVisible = (l, now) => l.status !== 'draft' || now - Date.parse(l.created_at) <= DRAFT_DAYS * 86400_000

/** วันครบงวดที่ n (1-based) ที่ 12:00 เวลาไทย เป็น ISO — ใช้เป็น paid_at ของ "จ่ายไปแล้ว N งวด" @param {string} firstDue @param {number} n */
export const dueIso = (firstDue, n) => new Date(Date.parse(`${schedule(firstDue, n)[n - 1]}T12:00:00+07:00`)).toISOString()
