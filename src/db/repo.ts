import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { dailyNet } from '../domain/balance.js'
import { payable } from '../domain/debt.js'
import { effect, splitShares, treaterOf } from '../domain/split.js'
import { addDays, bangkokDate, businessDay } from '../domain/time.js'
import type { SplitMode } from '../domain/split.js'
import { log } from '../log.ts'

export type Slot = 0 | 1
export type Couple = {
  id: number; line_group_id: string; settle_time: string; min_transfer: number; default_split: SplitMode; created_at: string
  ai_daily_cap: number | null; slip_retention_days: number | null; stale_slip_hours: number | null; pending_answer_hours: number | null
  onboard_nudged_on: string | null; dup_window_minutes: number | null
}
export type CoupleSettings = Partial<Pick<Couple, 'settle_time' | 'min_transfer' | 'default_split' | 'ai_daily_cap' | 'slip_retention_days' | 'stale_slip_hours' | 'pending_answer_hours' | 'dup_window_minutes'>>
export type Member = {
  id: number; couple_id: number; line_user_id: string; display_name: string; promptpay_id: string | null; bank_names: string
  account_suffixes?: string // JSON array เลขท้ายบัญชี 4 หลัก (ไม่มี = ยังไม่ตั้ง)
  bank_name?: string | null; bank_account?: string | null // บัญชีรับเงิน (แทน QR เมื่อไม่มีพร้อมเพย์) · อยู่ใน DB เท่านั้น
}
export type Expense = {
  id: number; couple_id: number; paid_by: number; amount_satang: number; merchant: string; category: string | null
  occurred_at: string; day: string; split_mode: SplitMode; ratio: number | null; source: 'text' | 'slip' | 'manual'
  slip_id: number | null; status: 'active' | 'deleted'; created_by: number | null; created_at: string
  treated_by: number | null // ใครเลี้ยง (B19) · null + treat = คนจ่ายเลี้ยง (ข้อมูลก่อน B19)
  shares: [number, number]; payer: Slot
}
export type Slip = {
  id: number; couple_id: number; member_id: number; image_path: string | null; qr_trans_ref: string | null; bank: string | null
  amount_satang: number | null; sender_name: string | null; receiver_name: string | null; ai_json: string | null
  confidence: number | null; kind: 'expense' | 'settlement' | 'unknown'; status: 'pending' | 'await_amount' | 'done'; created_at: string
  rule: string | null; ignored: number // ignored=1 → "ไม่นับ" (โชว์ในแอป กดนับได้) · 2 → ลบแล้ว (ไม่โชว์ ไม่นับ)
}
export type Summary = {
  id: number; couple_id: number; date: string; net_satang: number; carried_in: number; paid_satang: number
  action: 'zero' | 'carry' | 'request'; qr_token: string | null; sent_message_id: string | null; settled: number; created_at: string
}
export type Settlement = {
  id: number; couple_id: number; from_member: number; to_member: number; amount_satang: number; day: string; summary_id: number | null; slip_id: number | null
  status: 'active' | 'deleted'; kind: 'transfer' | 'manual_close'; created_by: number | null; created_at: string
}

export type Loan = {
  id: number; couple_id: number; lender: number; borrower: number; title: string; principal_satang: number; installment_satang: number
  count: number; first_due: string; status: 'draft' | 'active' | 'closed' | 'cancelled'; remind: number; snooze_until: string | null
  created_by: number | null; created_at: string; confirmed_at: string | null; closed_at: string | null; cancelled_at: string | null; forgiven_at: string | null
}
export type LoanPayment = {
  id: number; loan_id: number; slip_id: number | null; amount_satang: number; paid_at: string; source: 'slip' | 'manual' | 'prior'
  status: 'pending' | 'active' | 'deleted'; created_by: number | null; created_at: string
}

export type Debt = {
  id: number; couple_id: number; lender: number; borrower: number; status: 'draft' | 'active' | 'closed' | 'cancelled'
  remind: number; remind_day: number; target_satang: number | null; last_remind: string | null
  created_by: number | null; created_at: string; confirmed_at: string | null; closed_at: string | null; cancelled_at: string | null
}
export type DebtEntry = {
  id: number; debt_id: number; kind: 'opening' | 'borrow' | 'repay'; amount_satang: number; note: string | null; occurred_at: string; slip_id: number | null
  status: 'pending' | 'active' | 'deleted'; created_by: number | null; created_at: string; deleted_by: number | null; deleted_at: string | null; pays_id: number | null
}

export type NewExpense = {
  coupleId: number; paidBy: number; amount: number; merchant: string; category?: string | null; occurredAt: string; day: string
  mode: SplitMode; ratio?: number | null; source: Expense['source']; slipId?: number | null; createdBy: number | null
  treatedBy?: number | null // ใครเลี้ยง (ปรับตามโหมดด้วย treaterOf)
  createdAt?: string // เวลาจากนาฬิกาของแอป (ไม่ใส่ = เวลา DB)
}
/** treatedBy ไม่ใส่ + เปลี่ยน mode = ล้างคนเลี้ยง · ไม่ใส่ทั้งคู่ = คงเดิม (ปรับตามโหมด/คนจ่ายใหม่ด้วย treaterOf) */
export type ExpensePatch = Partial<{ merchant: string; amount: number; mode: SplitMode; ratio: number | null; paidBy: number; category: string | null; treatedBy: number | null }>

type Row = Record<string, SQLInputValue>

export class Repo {
  db: DatabaseSync
  private inTx = false // ไม่ใช้ db.isTransaction เพราะเพิ่งมีใน Node 22.16+
  constructor(db: DatabaseSync) {
    this.db = db
  }

  private get<T>(sql: string, ...p: SQLInputValue[]): T | undefined {
    return this.db.prepare(sql).get(...p) as T | undefined
  }
  private all<T>(sql: string, ...p: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...p) as T[]
  }
  private run(sql: string, ...p: SQLInputValue[]): number {
    return Number(this.db.prepare(sql).run(...p).lastInsertRowid)
  }

  tx<T>(fn: () => T): T {
    if (this.inTx) return fn()
    this.db.exec('BEGIN IMMEDIATE')
    this.inTx = true
    try {
      const r = fn()
      this.db.exec('COMMIT')
      return r
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    } finally {
      this.inTx = false
    }
  }

  // ---------- couples ----------
  coupleByGroup(groupId: string) {
    return this.get<Couple>('SELECT * FROM couples WHERE line_group_id = ?', groupId)
  }
  couple(id: number) {
    return this.get<Couple>('SELECT * FROM couples WHERE id = ?', id)
  }
  allCouples() {
    return this.all<Couple>('SELECT * FROM couples ORDER BY id')
  }
  /** createdAt: เวลาจากนาฬิกาของแอป (ไม่ใส่ = เวลา DB) · ใช้กันสรุปวันก่อนที่คู่ถูกสร้าง */
  createCouple(groupId: string, minTransfer = 5000, createdAt?: string): Couple {
    this.run("INSERT OR IGNORE INTO couples (line_group_id, min_transfer, created_at) VALUES (?, ?, COALESCE(?, strftime('%Y-%m-%dT%H:%M:%SZ','now')))", groupId, minTransfer, createdAt ?? null)
    return this.coupleByGroup(groupId)!
  }
  /**
   * วันทางบัญชีที่รายการใหม่ควรเข้า ณ เวลา ms = businessDay ตามเวลาสรุปของคู่ แต่ไม่ก่อนวันถัดจากสรุปล่าสุด
   * (เลื่อนเวลาสรุปให้ช้าลงหลังสรุปไปแล้ว เช่น 21:00 → 23:00 ตอน 22:00 · รายการช่วงนั้นต้องไม่ตกไปอยู่ในวันที่ปิดแล้ว)
   */
  dayOf(couple: Couple, ms: number) {
    const d = businessDay(ms, couple.settle_time)
    const last = this.latestSummary(couple.id)?.date
    return last && last >= d ? addDays(last, 1) : d
  }
  updateCouple(id: number, p: CoupleSettings, memberId: number | null) {
    const before = this.couple(id)!
    const cols = Object.keys(p)
    if (cols.length) this.run(`UPDATE couples SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, ...(Object.values(p) as SQLInputValue[]), id)
    const after = this.couple(id)!
    this.audit(id, 'couple', id, memberId, 'settings', before, after)
    return after
  }
  /** จด "เตือนตั้งค่าแล้ววันนี้" · คืน true ถ้าวันนี้ยังไม่เคยเตือน (atomic) */
  markNudged(id: number, day: string) {
    return Number(this.db.prepare('UPDATE couples SET onboard_nudged_on = ? WHERE id = ? AND (onboard_nudged_on IS NULL OR onboard_nudged_on <> ?)').run(day, id, day).changes) > 0
  }
  /** เคยมีสลิปโอนระหว่างคู่ที่จับชื่อคนนี้ได้ตรง (กฎ partner) → ชื่อบนสลิปใช้ได้แล้วแม้ไม่ได้ตั้ง bank_names */
  partnerSlipMatched(memberId: number) {
    return !!this.get(`SELECT 1 FROM settlements s JOIN slips p ON p.id = s.slip_id
      WHERE s.status = 'active' AND p.rule = 'partner' AND (s.to_member = ? OR (s.from_member = ? AND s.created_by IS NOT ?)) LIMIT 1`, memberId, memberId, memberId)
  }
  /** จำนวนสิ่งที่จะหายถ้าลบทั้งหมด (แสดงก่อนยืนยัน) */
  wipeCounts(id: number) {
    const n = (t: string) => this.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t} WHERE couple_id = ?`, id)!.n
    return { expenses: n('expenses'), settlements: n('settlements'), slips: n('slips'), summaries: n('daily_summaries') }
  }
  deleteCouple(id: number) {
    this.run('DELETE FROM couples WHERE id = ?', id)
  }

  // ---------- members ----------
  members(coupleId: number) {
    return this.all<Member>('SELECT * FROM members WHERE couple_id = ? ORDER BY id', coupleId)
  }
  member(id: number) {
    return this.get<Member>('SELECT * FROM members WHERE id = ?', id)
  }
  memberByLineUser(coupleId: number, lineUserId: string) {
    return this.get<Member>('SELECT * FROM members WHERE couple_id = ? AND line_user_id = ?', coupleId, lineUserId)
  }
  membersByLineUser(lineUserId: string) {
    return this.all<Member>('SELECT * FROM members WHERE line_user_id = ? ORDER BY id', lineUserId)
  }
  addMember(coupleId: number, lineUserId: string, displayName: string): Member {
    const id = this.run('INSERT INTO members (couple_id, line_user_id, display_name) VALUES (?, ?, ?)', coupleId, lineUserId, displayName)
    return this.member(id)!
  }
  updateMember(id: number, p: Partial<{ display_name: string; promptpay_id: string | null; bank_names: string[]; account_suffixes: string[]; bank_name: string | null; bank_account: string | null }>) {
    const m = this.member(id)!
    const keep = <K extends keyof typeof p>(k: K, cur: unknown) => (p[k] !== undefined ? p[k] : cur) as SQLInputValue
    this.run(
      'UPDATE members SET display_name = ?, promptpay_id = ?, bank_names = ?, account_suffixes = ?, bank_name = ?, bank_account = ? WHERE id = ?',
      p.display_name ?? m.display_name, keep('promptpay_id', m.promptpay_id),
      p.bank_names ? JSON.stringify(p.bank_names) : m.bank_names, p.account_suffixes ? JSON.stringify(p.account_suffixes) : m.account_suffixes ?? '[]',
      keep('bank_name', m.bank_name ?? null), keep('bank_account', m.bank_account ?? null), id,
    )
    return this.member(id)!
  }
  slotOf(coupleId: number, memberId: number): Slot {
    const i = this.members(coupleId).findIndex((m) => m.id === memberId)
    if (i < 0) throw new Error('member ไม่อยู่ใน couple นี้')
    return i as Slot
  }

  // ---------- expenses ----------
  private hydrate(row: Omit<Expense, 'shares' | 'payer'> | undefined): Expense | undefined {
    if (!row) return undefined
    const ms = this.members(row.couple_id)
    const shares: [number, number] = [0, 0]
    for (const s of this.all<{ member_id: number; share_satang: number }>('SELECT member_id, share_satang FROM expense_shares WHERE expense_id = ?', row.id)) {
      shares[ms.findIndex((m) => m.id === s.member_id) as Slot] = s.share_satang
    }
    return { ...row, shares, payer: ms.findIndex((m) => m.id === row.paid_by) as Slot }
  }
  expense(id: number) {
    return this.hydrate(this.get('SELECT * FROM expenses WHERE id = ?', id))
  }
  expensesByDay(coupleId: number, day: string, includeDeleted = false) {
    const rows = this.all<Expense>(`SELECT * FROM expenses WHERE couple_id = ? AND day = ? ${includeDeleted ? '' : "AND status = 'active'"} ORDER BY occurred_at, id`, coupleId, day)
    return rows.map((r) => this.hydrate(r)!)
  }
  expensesBetween(coupleId: number, from: string, to: string) {
    return this.all<Expense>("SELECT * FROM expenses WHERE couple_id = ? AND day BETWEEN ? AND ? AND status = 'active' ORDER BY day, occurred_at, id", coupleId, from, to).map((r) => this.hydrate(r)!)
  }
  /** รายการของคนจ่ายเดียวกัน ยอดเท่ากัน ที่สร้างตั้งแต่ sinceIso ถึงก่อนรายการ e (ใช้เตือนว่าอาจซ้ำ) */
  similarBefore(e: Expense, sinceIso: string) {
    return this.get<Expense>(`SELECT * FROM expenses WHERE couple_id = ? AND paid_by = ? AND amount_satang = ? AND status = 'active' AND id <> ?
      AND created_at >= ? AND created_at <= ? ORDER BY created_at DESC, id DESC LIMIT 1`, e.couple_id, e.paid_by, e.amount_satang, e.id, sinceIso, e.created_at)
  }
  /** รายการล่าสุดที่คนนี้สร้างและยังไม่ถูกลบ (expense, settlement หรือรายการในบัญชียืม) · ลำดับจาก audit_log */
  lastRecordBy(coupleId: number, memberId: number): { entity: 'expense'; row: Expense } | { entity: 'settlement'; row: Settlement } | { entity: 'debt_entry'; row: DebtEntry } | undefined {
    const r = this.get<{ entity: 'expense' | 'settlement' | 'debt_entry'; entity_id: number }>(
      `SELECT a.entity, a.entity_id FROM audit_log a
       LEFT JOIN expenses e ON a.entity = 'expense' AND e.id = a.entity_id
       LEFT JOIN settlements s ON a.entity = 'settlement' AND s.id = a.entity_id
       LEFT JOIN debt_entries d ON a.entity = 'debt_entry' AND d.id = a.entity_id AND d.kind <> 'opening' AND d.debt_id IN (SELECT id FROM debts WHERE status = 'active')
       WHERE a.couple_id = ? AND a.member_id = ? AND a.action = 'create' AND (e.status = 'active' OR s.status = 'active' OR d.status <> 'deleted')
       ORDER BY a.id DESC LIMIT 1`, coupleId, memberId)
    if (!r) return undefined
    if (r.entity === 'debt_entry') return { entity: 'debt_entry', row: this.debtEntry(r.entity_id)! }
    return r.entity === 'expense' ? { entity: 'expense', row: this.expense(r.entity_id)! } : { entity: 'settlement', row: this.settlement(r.entity_id)! }
  }

  private writeShares(e: { id: number; couple_id: number; amount_satang: number; split_mode: SplitMode; ratio: number | null; paid_by: number }) {
    const ms = this.members(e.couple_id)
    if (ms.length < 2) throw new Error('ต้องมีสมาชิกครบ 2 คนก่อนบันทึกรายการ')
    const payer = ms.findIndex((m) => m.id === e.paid_by) as Slot
    if (payer < 0) throw new Error('คนจ่ายไม่อยู่ใน couple นี้')
    const shares = splitShares(e.amount_satang, e.split_mode, payer, e.id, e.ratio ?? 50)
    this.run('DELETE FROM expense_shares WHERE expense_id = ?', e.id)
    for (const i of [0, 1] as const) this.run('INSERT INTO expense_shares (expense_id, member_id, share_satang) VALUES (?, ?, ?)', e.id, ms[i].id, shares[i])
  }

  createExpense(n: NewExpense): Expense {
    return this.tx(() => {
      const id = this.run(
        `INSERT INTO expenses (couple_id, paid_by, amount_satang, merchant, category, occurred_at, day, split_mode, ratio, source, slip_id, created_by, treated_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, strftime('%Y-%m-%dT%H:%M:%SZ','now')))`,
        n.coupleId, n.paidBy, n.amount, n.merchant, n.category ?? null, n.occurredAt, n.day, n.mode, n.ratio ?? null, n.source, n.slipId ?? null, n.createdBy,
        treaterOf(n.mode, n.paidBy, n.treatedBy), n.createdAt ?? null,
      )
      const e = this.get<Expense>('SELECT * FROM expenses WHERE id = ?', id)!
      this.writeShares(e)
      if (n.slipId) this.run('UPDATE slips SET ignored = 0 WHERE id = ?', n.slipId)
      const full = this.expense(id)!
      this.audit(n.coupleId, 'expense', id, n.createdBy, 'create', null, full)
      return full
    })
  }

  /** วันนั้นสรุปยอดไปแล้วหรือยัง — ถ้าแล้ว การแก้/ลบจะสร้างยอดปรับปรุงเข้าวันนี้แทน */
  isClosed(coupleId: number, day: string) {
    return !!this.get('SELECT 1 FROM daily_summaries WHERE couple_id = ? AND date = ?', coupleId, day)
  }

  private adjustIfClosed(before: Expense, after: Expense | null, today: string, reason: string) {
    if (!this.isClosed(before.couple_id, before.day)) return
    const delta = (after ? effect(after.payer, after.shares) : 0) - (before.status === 'active' ? effect(before.payer, before.shares) : 0)
    if (delta !== 0) this.run('INSERT INTO adjustments (couple_id, day, delta_satang, expense_id, reason) VALUES (?, ?, ?, ?, ?)', before.couple_id, today, delta, before.id, reason)
  }

  updateExpense(id: number, p: ExpensePatch, memberId: number | null, today: string): Expense {
    return this.tx(() => {
      const before = this.expense(id)
      if (!before || before.status !== 'active') throw new Error('ไม่พบรายการ')
      const next = {
        merchant: p.merchant ?? before.merchant,
        amount_satang: p.amount ?? before.amount_satang,
        split_mode: p.mode ?? before.split_mode,
        ratio: p.ratio !== undefined ? p.ratio : before.ratio,
        paid_by: p.paidBy ?? before.paid_by,
        category: p.category !== undefined ? p.category : before.category,
      }
      const treated = p.treatedBy !== undefined ? p.treatedBy : p.mode !== undefined ? null : before.treated_by
      this.run('UPDATE expenses SET merchant = ?, amount_satang = ?, split_mode = ?, ratio = ?, paid_by = ?, category = ?, treated_by = ? WHERE id = ?',
        next.merchant, next.amount_satang, next.split_mode, next.ratio, next.paid_by, next.category, treaterOf(next.split_mode, next.paid_by, treated), id)
      this.writeShares({ ...before, ...next })
      const after = this.expense(id)!
      this.adjustIfClosed(before, after, today, 'แก้รายการของวันที่ปิดยอดแล้ว')
      this.audit(before.couple_id, 'expense', id, memberId, 'update', before, after)
      return after
    })
  }

  deleteExpense(id: number, memberId: number | null, today: string): Expense {
    return this.tx(() => {
      const before = this.expense(id)
      if (!before || before.status !== 'active') throw new Error('ไม่พบรายการ')
      this.run("UPDATE expenses SET status = 'deleted' WHERE id = ?", id)
      if (before.slip_id) this.run('UPDATE slips SET ignored = 2 WHERE id = ?', before.slip_id) // ลบ = หายจริง ไม่กลับไปโผล่ใน "สลิปที่ไม่นับ" · "ไม่นับ" ตั้ง 1 เองหลังเรียก
      this.adjustIfClosed(before, null, today, 'ลบรายการของวันที่ปิดยอดแล้ว')
      const after = this.expense(id)!
      this.audit(before.couple_id, 'expense', id, memberId, 'delete', before, after)
      return after
    })
  }

  adjustmentsSum(coupleId: number, day: string) {
    return this.get<{ s: number }>('SELECT COALESCE(SUM(delta_satang), 0) AS s FROM adjustments WHERE couple_id = ? AND day = ?', coupleId, day)!.s
  }

  /** ส่วนต่างจากการแก้/ลบบิลหลังสรุป แยกตามวันของบิล · counted_on = วันที่ส่วนต่างไปเข้ายอด */
  corrections(coupleId: number, from: string, to: string) {
    return this.all<{ day: string; delta: number; counted_on: string }>(`SELECT e.day AS day, SUM(a.delta_satang) AS delta, GROUP_CONCAT(DISTINCT a.day) AS counted_on
      FROM adjustments a JOIN expenses e ON e.id = a.expense_id WHERE a.couple_id = ? AND e.day BETWEEN ? AND ? GROUP BY e.day HAVING delta <> 0`, coupleId, from, to)
  }

  // ---------- slips ----------
  createSlip(s: Partial<Slip> & { couple_id: number; member_id: number }): Slip {
    const cols = Object.keys(s)
    const id = this.run(`INSERT INTO slips (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, ...(Object.values(s) as SQLInputValue[]))
    return this.slip(id)!
  }
  slip(id: number) {
    return this.get<Slip>('SELECT * FROM slips WHERE id = ?', id)
  }
  slipByTransRef(ref: string) {
    return this.get<Slip>('SELECT * FROM slips WHERE qr_trans_ref = ?', ref)
  }
  updateSlip(id: number, p: Partial<Slip>) {
    const cols = Object.keys(p)
    if (cols.length) this.run(`UPDATE slips SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, ...(Object.values(p) as SQLInputValue[]), id)
    return this.slip(id)!
  }
  awaitingSlip(coupleId: number, memberId: number) {
    return this.get<Slip>("SELECT * FROM slips WHERE couple_id = ? AND member_id = ? AND status = 'await_amount' ORDER BY id DESC LIMIT 1", coupleId, memberId)
  }
  /** จำนวนรูปที่ส่งให้ AI อ่านตั้งแต่ sinceIso (ใช้คุมงบรายวัน) */
  aiCountSince(coupleId: number, sinceIso: string) {
    return this.get<{ n: number }>('SELECT COUNT(*) AS n FROM slips WHERE couple_id = ? AND ai_json IS NOT NULL AND created_at >= ?', coupleId, sinceIso)!.n
  }
  slipImagesBefore(beforeIso: string) {
    return this.all<Slip>('SELECT * FROM slips WHERE image_path IS NOT NULL AND created_at < ?', beforeIso)
  }
  slipImages(coupleId: number) {
    return this.all<Slip>('SELECT * FROM slips WHERE couple_id = ? AND image_path IS NOT NULL', coupleId)
  }
  /** สลิปเก่าที่ถามแล้วไม่มีใครตอบภายในเวลา → ไม่นับ */
  expireStaleSlips(coupleId: number, cutoffIso: string) {
    this.run("UPDATE slips SET ignored = 1, status = 'done' WHERE couple_id = ? AND status = 'pending' AND rule = 'stale' AND created_at < ?", coupleId, cutoffIso)
  }
  ignoredSlips(coupleId: number, sinceIso: string) {
    return this.all<Slip>('SELECT * FROM slips WHERE couple_id = ? AND ignored = 1 AND amount_satang IS NOT NULL AND created_at >= ? ORDER BY id DESC', coupleId, sinceIso)
  }
  /** ค่าใช้จ่ายล่าสุดของสลิปที่ถูกย้ายออกไป (ใช้คืนค่าที่เคยแก้ไว้) */
  movedExpense(slipId: number) {
    const e = this.get<{ id: number }>("SELECT id FROM expenses WHERE slip_id = ? AND status = 'deleted' ORDER BY id DESC LIMIT 1", slipId)
    return e && this.expense(e.id)
  }
  /** รายการที่ยังนับอยู่ของสลิปนี้ (มีได้อย่างเดียว) */
  recordOfSlip(slipId: number) {
    const e = this.get<{ id: number }>("SELECT id FROM expenses WHERE slip_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1", slipId)
    if (e) return { entity: 'expense' as const, row: this.expense(e.id)! }
    const s = this.get<Settlement>("SELECT * FROM settlements WHERE slip_id = ? AND status = 'active' ORDER BY id DESC LIMIT 1", slipId)
    return s ? { entity: 'settlement' as const, row: s } : undefined
  }

  // ---------- settlements ----------
  createSettlement(s: {
    coupleId: number; from: number; to: number; amount: number; day: string; summaryId: number | null; slipId?: number | null; createdBy: number | null
    kind?: Settlement['kind']; createdAt?: string
  }) {
    const id = this.run(`INSERT INTO settlements (couple_id, from_member, to_member, amount_satang, day, summary_id, slip_id, created_by, kind, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, strftime('%Y-%m-%dT%H:%M:%SZ','now')))`,
      s.coupleId, s.from, s.to, s.amount, s.day, s.summaryId, s.slipId ?? null, s.createdBy, s.kind ?? 'transfer', s.createdAt ?? null)
    if (s.slipId) this.run('UPDATE slips SET ignored = 0 WHERE id = ?', s.slipId)
    const row = this.settlement(id)!
    this.audit(s.coupleId, 'settlement', id, s.createdBy, 'create', null, row)
    return row
  }
  settlement(id: number) {
    return this.get<Settlement>('SELECT * FROM settlements WHERE id = ?', id)
  }
  unmatchedSettlements(coupleId: number, day: string) {
    return this.all<Settlement>("SELECT * FROM settlements WHERE couple_id = ? AND day = ? AND summary_id IS NULL AND status = 'active' ORDER BY id", coupleId, day)
  }
  /** ทุกการโอนที่ยังนับของวันนั้น (ทั้งที่ผูกสรุปและไม่ผูก) — ใช้แสดงในแอป */
  settlementsByDay(coupleId: number, day: string) {
    return this.all<Settlement>("SELECT * FROM settlements WHERE couple_id = ? AND day = ? AND status = 'active' ORDER BY id", coupleId, day)
  }

  /**
   * ลบการโอน (soft) แล้วคืนยอดให้เท่าก่อนบันทึก:
   * ผูกสรุป → ย้อน paid/settled ของสรุปนั้น (ถ้ามีสรุปวันหลังกว่าแล้ว ยอดยกมาถูกแช่ไปแล้ว → ใส่ยอดปรับปรุงเข้าวันนี้ด้วย)
   * ไม่ผูก แต่วันนั้นปิดยอดแล้ว → ยอดปรับปรุงเข้าวันนี้ แบบเดียวกับ expense
   */
  deleteSettlement(id: number, memberId: number | null, today: string): Settlement {
    return this.tx(() => {
      const before = this.settlement(id)
      if (!before || before.status !== 'active') throw new Error('ไม่พบรายการ')
      const ms = this.members(before.couple_id)
      const signed = ms[1]?.id === before.from_member ? before.amount_satang : -before.amount_satang // ผลต่อ paid ของสรุป = −ผลต่อ N
      this.run("UPDATE settlements SET status = 'deleted' WHERE id = ?", id)
      if (before.slip_id) this.run('UPDATE slips SET ignored = 2 WHERE id = ?', before.slip_id)
      let adjust = false
      const s = before.summary_id ? this.summaryById(before.summary_id) : undefined
      if (s) {
        const paid = s.paid_satang - signed
        adjust = (this.latestSummary(before.couple_id)?.date ?? '') > s.date
        const fixed = adjust ? 0 : this.owed(s) - this.outstanding(s) // สรุปล่าสุด: รวมส่วนที่แก้ย้อนหลัง
        const net = s.net_satang + fixed
        const left = net - paid
        // ส่วนที่แก้ถูกโอนแยกไปแล้ว (ไม่ผูกสรุป) → ไม่เปิดสรุปกลับมาทวงซ้ำ ใช้ยอดสดแทน
        const paidApart = fixed !== 0 && this.unmatchedSettlements(s.couple_id, today).length > 0
        this.updateSummary(s.id, { paid_satang: paid, settled: paidApart || net === 0 || left === 0 || Math.sign(left) !== Math.sign(net) ? 1 : 0 })
      } else adjust = this.isClosed(before.couple_id, before.day)
      if (adjust) this.run('INSERT INTO adjustments (couple_id, day, delta_satang, reason) VALUES (?, ?, ?, ?)', before.couple_id, today, signed, 'ลบการโอนของวันที่ปิดยอดแล้ว')
      const after = this.settlement(id)!
      this.audit(before.couple_id, 'settlement', id, memberId, 'delete', before, after)
      return after
    })
  }

  // ---------- daily_summaries ----------
  summary(coupleId: number, date: string) {
    return this.get<Summary>('SELECT * FROM daily_summaries WHERE couple_id = ? AND date = ?', coupleId, date)
  }
  summaryById(id: number) {
    return this.get<Summary>('SELECT * FROM daily_summaries WHERE id = ?', id)
  }
  latestSummary(coupleId: number, beforeDate = '9999-12-31') {
    return this.get<Summary>('SELECT * FROM daily_summaries WHERE couple_id = ? AND date < ? ORDER BY date DESC LIMIT 1', coupleId, beforeDate)
  }
  summariesBetween(coupleId: number, from: string, to: string) {
    return this.all<Summary>('SELECT * FROM daily_summaries WHERE couple_id = ? AND date BETWEEN ? AND ? ORDER BY date', coupleId, from, to)
  }
  /** INSERT แบบ idempotent: มีอยู่แล้วคืน null */
  createSummary(s: { coupleId: number; date: string; net: number; carriedIn: number; action: Summary['action']; qrToken?: string | null; createdAt?: string }): Summary | null {
    const r = this.db.prepare("INSERT OR IGNORE INTO daily_summaries (couple_id, date, net_satang, carried_in, action, qr_token, settled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, strftime('%Y-%m-%dT%H:%M:%SZ','now')))")
      .run(s.coupleId, s.date, s.net, s.carriedIn, s.action, s.qrToken ?? null, s.net === 0 ? 1 : 0, s.createdAt ?? null)
    return r.changes ? this.summaryById(Number(r.lastInsertRowid))! : null
  }
  updateSummary(id: number, p: Partial<Pick<Summary, 'sent_message_id' | 'settled' | 'paid_satang' | 'qr_token' | 'action'>>) {
    const cols = Object.keys(p)
    this.run(`UPDATE daily_summaries SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, ...(Object.values(p) as SQLInputValue[]), id)
    return this.summaryById(id)!
  }

  // ---------- ledger ----------
  /** ยอดคงค้างของสรุปหนึ่งวัน (บวก = B ค้าง A) */
  outstanding(s: Summary) {
    return s.net_satang - s.paid_satang
  }
  /** สรุปล่าสุดที่ยังรอโอน · กด "ปิดยอดเป็น 0" หลังสรุปโดยไม่ผูกสรุป (ยอดสดกลับทิศ) = ไม่รอแล้ว · ลบการปิดยอด = กลับมารอ */
  openSummary(coupleId: number) {
    const s = this.latestSummary(coupleId)
    if (!s || s.settled) return undefined
    return this.get("SELECT 1 FROM settlements WHERE couple_id = ? AND day > ? AND summary_id IS NULL AND kind = 'manual_close' AND status = 'active'", coupleId, s.date) ? undefined : s
  }
  /** ยอดที่ต้องโอนของสรุป**ล่าสุด** = ยอดค้าง + ส่วนที่แก้รายการย้อนหลังหลังสรุป · ไม่รวมบิลใหม่ */
  owed(s: Summary) {
    return this.outstanding(s) + this.get<{ s: number }>('SELECT COALESCE(SUM(delta_satang), 0) AS s FROM adjustments WHERE couple_id = ? AND day > ?', s.couple_id, s.date)!.s
  }
  /** สถานะยอดของวันทางบัญชี `day` ณ ตอนนี้ */
  ledger(coupleId: number, day: string) {
    const prev = this.latestSummary(coupleId, day)
    const carriedIn = prev ? this.outstanding(prev) : 0
    const expenses = this.expensesByDay(coupleId, day)
    const ms = this.members(coupleId)
    const settlements = this.unmatchedSettlements(coupleId, day).map((s) => ({ from: ms.findIndex((m) => m.id === s.from_member) as Slot, amount: s.amount_satang }))
    const adjustments = this.adjustmentsSum(coupleId, day)
    return { day, carriedIn, adjustments, expenses, settlements, net: dailyNet({ expenses, settlements, carriedIn, adjustments }) }
  }

  // ---------- loans (B21) ----------
  createLoan(l: { coupleId: number; lender: number; borrower: number; title: string; principal: number; installment: number; count: number; firstDue: string; createdBy: number; createdAt?: string }): Loan {
    const id = this.run(`INSERT INTO loans (couple_id, lender, borrower, title, principal_satang, installment_satang, count, first_due, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, strftime('%Y-%m-%dT%H:%M:%SZ','now')))`,
      l.coupleId, l.lender, l.borrower, l.title, l.principal, l.installment, l.count, l.firstDue, l.createdBy, l.createdAt ?? null)
    const row = this.loan(id)!
    this.audit(l.coupleId, 'loan', id, l.createdBy, 'create', null, row)
    return row
  }
  loan(id: number) {
    return this.get<Loan>('SELECT * FROM loans WHERE id = ?', id)
  }
  activeLoan(coupleId: number) {
    return this.get<Loan>("SELECT * FROM loans WHERE couple_id = ? AND status = 'active'", coupleId)
  }
  loansOf(coupleId: number) {
    return this.all<Loan>('SELECT * FROM loans WHERE couple_id = ? ORDER BY id DESC', coupleId)
  }
  updateLoan(id: number, p: Partial<Pick<Loan, 'status' | 'confirmed_at' | 'closed_at' | 'cancelled_at' | 'forgiven_at' | 'remind' | 'snooze_until'>>, memberId: number | null, action = 'update') {
    const before = this.loan(id)!
    const cols = Object.keys(p)
    this.run(`UPDATE loans SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, ...(Object.values(p) as SQLInputValue[]), id)
    const after = this.loan(id)!
    this.audit(before.couple_id, 'loan', id, memberId, action, before, after)
    return after
  }
  loanPayments(loanId: number, statuses = ['active']) {
    return this.all<LoanPayment>(`SELECT * FROM loan_payments WHERE loan_id = ? AND status IN (${statuses.map(() => '?').join(',')}) ORDER BY paid_at, id`, loanId, ...statuses)
  }
  loanPayment(id: number) {
    return this.get<LoanPayment>('SELECT * FROM loan_payments WHERE id = ?', id)
  }
  /** ค่าผ่อนที่ยังนับของสลิปนี้ */
  loanPaymentOfSlip(slipId: number) {
    return this.get<LoanPayment>("SELECT * FROM loan_payments WHERE slip_id = ? AND status = 'active'", slipId)
  }
  addLoanPayment(p: { loanId: number; amount: number; paidAt: string; source: LoanPayment['source']; slipId?: number | null; createdBy: number | null; status?: 'active' | 'pending'; createdAt?: string }): LoanPayment {
    return this.tx(() => {
      const loan = this.loan(p.loanId)!
      const id = this.run(`INSERT INTO loan_payments (loan_id, slip_id, amount_satang, paid_at, source, status, created_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, COALESCE(?, strftime('%Y-%m-%dT%H:%M:%SZ','now')))`,
        p.loanId, p.slipId ?? null, p.amount, p.paidAt, p.source, p.status ?? 'active', p.createdBy, p.createdAt ?? null)
      if (p.slipId) this.run('UPDATE slips SET ignored = 0 WHERE id = ?', p.slipId)
      const row = this.loanPayment(id)!
      this.audit(loan.couple_id, 'loan_payment', id, p.createdBy, 'create', null, row)
      this.syncLoan(loan.id, p.createdBy, p.createdAt)
      return row
    })
  }
  /** pending → active (ผู้ให้ยืมยืนยัน) */
  confirmLoanPayment(id: number, memberId: number, at?: string) {
    return this.tx(() => {
      const before = this.loanPayment(id)!
      this.run("UPDATE loan_payments SET status = 'active' WHERE id = ? AND status = 'pending'", id)
      const after = this.loanPayment(id)!
      this.audit(this.loan(before.loan_id)!.couple_id, 'loan_payment', id, memberId, 'confirm', before, after)
      this.syncLoan(before.loan_id, memberId, at)
      return after
    })
  }
  deleteLoanPayment(id: number, memberId: number | null, at?: string) {
    return this.tx(() => {
      const before = this.loanPayment(id)
      if (!before || before.status === 'deleted') throw new Error('ไม่พบรายการ')
      this.run("UPDATE loan_payments SET status = 'deleted' WHERE id = ?", id)
      const after = this.loanPayment(id)!
      this.audit(this.loan(before.loan_id)!.couple_id, 'loan_payment', id, memberId, 'delete', before, after)
      this.syncLoan(before.loan_id, memberId, at)
      return after
    })
  }
  /**
   * จ่ายครบ → closed · ลบ payment จนไม่ครบ → active อีกครั้ง (ยกเว้นยกหนี้แล้ว หรือคู่มีหนี้ active อื่นอยู่แล้ว)
   */
  private syncLoan(loanId: number, memberId: number | null, at?: string) {
    const l = this.loan(loanId)!
    const paid = this.loanPayments(loanId).reduce((s, p) => s + p.amount_satang, 0)
    const done = paid >= l.installment_satang * l.count
    if (l.status === 'active' && done) this.updateLoan(loanId, { status: 'closed', closed_at: at ?? new Date().toISOString() }, memberId, 'close')
    else if (l.status === 'closed' && !done && !l.forgiven_at && !this.activeLoan(l.couple_id)) this.updateLoan(loanId, { status: 'active', closed_at: null }, memberId, 'reopen')
  }
  /** สลิปที่ผูกค่าผ่อน: ยังมีหนี้ที่เปิด → เก็บรูป (null) · ปิด/ยกเลิกแล้ว → วันที่จบล่าสุด · ไม่ผูก = undefined */
  loanSlipHold(slipId: number): { open: boolean; endedAt: string | null } | undefined {
    const rows = this.all<{ status: Loan['status']; ended: string | null }>(`SELECT l.status, COALESCE(l.closed_at, l.cancelled_at) AS ended
      FROM loan_payments p JOIN loans l ON l.id = p.loan_id WHERE p.slip_id = ? AND p.status <> 'deleted'`, slipId)
    if (!rows.length) return undefined
    if (rows.some((r) => r.status === 'draft' || r.status === 'active')) return { open: true, endedAt: null }
    return { open: false, endedAt: rows.map((r) => r.ended ?? '').sort().at(-1) || null }
  }

  // ---------- บัญชียืมสะสม (B25) ----------
  createDebt(d: { coupleId: number; lender: number; borrower: number; remindDay: number; target: number | null; createdBy: number; createdAt: string }): Debt {
    const id = this.run('INSERT INTO debts (couple_id, lender, borrower, remind_day, target_satang, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      d.coupleId, d.lender, d.borrower, d.remindDay, d.target, d.createdBy, d.createdAt)
    const row = this.debt(id)!
    this.audit(d.coupleId, 'debt', id, d.createdBy, 'create', null, row)
    return row
  }
  debt(id: number) {
    return this.get<Debt>('SELECT * FROM debts WHERE id = ?', id)
  }
  activeDebt(coupleId: number) {
    return this.get<Debt>("SELECT * FROM debts WHERE couple_id = ? AND status = 'active'", coupleId)
  }
  activeDebts() {
    return this.all<Debt>("SELECT * FROM debts WHERE status = 'active' ORDER BY id")
  }
  debtsOf(coupleId: number) {
    return this.all<Debt>('SELECT * FROM debts WHERE couple_id = ? ORDER BY id DESC', coupleId)
  }
  updateDebt(id: number, p: Partial<Pick<Debt, 'status' | 'confirmed_at' | 'closed_at' | 'cancelled_at' | 'remind' | 'remind_day' | 'target_satang' | 'last_remind'>>, memberId: number | null, action = 'update') {
    const before = this.debt(id)!
    const cols = Object.keys(p)
    this.run(`UPDATE debts SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`, ...(Object.values(p) as SQLInputValue[]), id)
    const after = this.debt(id)!
    this.audit(before.couple_id, 'debt', id, memberId, action, before, after)
    return after
  }
  /** ทุกแถวรวมที่ลบแล้ว (แสดงขีดฆ่า) · คนใช้กรอง status เอง */
  debtEntries(debtId: number) {
    return this.all<DebtEntry>('SELECT * FROM debt_entries WHERE debt_id = ? ORDER BY occurred_at, id', debtId)
  }
  debtEntry(id: number) {
    return this.get<DebtEntry>('SELECT * FROM debt_entries WHERE id = ?', id)
  }
  debtEntryOfSlip(slipId: number) {
    return this.get<DebtEntry>("SELECT * FROM debt_entries WHERE slip_id = ? AND status = 'active'", slipId)
  }
  addDebtEntry(p: { debtId: number; kind: DebtEntry['kind']; amount: number; note?: string | null; occurredAt: string; slipId?: number | null; status?: 'active' | 'pending'; createdBy: number; createdAt: string }): DebtEntry {
    return this.tx(() => {
      // คืนเท่ารายการที่ยืมพอดีรายการเดียว → จับคู่ให้ · หลายรายการ = คืนเป็นก้อนไว้ก่อน ให้คนเลือก
      const same = p.kind === 'repay' ? payable(this.debtEntries(p.debtId), p.amount).filter((b) => bangkokDate(Date.parse(b.occurred_at)) <= bangkokDate(Date.parse(p.occurredAt))) : []
      const id = this.run('INSERT INTO debt_entries (pays_id, debt_id, kind, amount_satang, note, occurred_at, slip_id, status, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        same.length === 1 ? same[0].id : null, p.debtId, p.kind, p.amount, p.note || null, p.occurredAt, p.slipId ?? null, p.status ?? 'active', p.createdBy, p.createdAt)
      if (p.slipId) this.run('UPDATE slips SET ignored = 0 WHERE id = ?', p.slipId)
      const row = this.debtEntry(id)!
      this.audit(this.debt(p.debtId)!.couple_id, 'debt_entry', id, p.createdBy, 'create', null, row)
      return row
    })
  }
  /** จับคู่การคืนกับรายการยืม · null = คืนเป็นก้อน (ยอดไม่เปลี่ยน) */
  setDebtPays(id: number, paysId: number | null, memberId: number) {
    return this.tx(() => {
      const before = this.debtEntry(id)!
      this.run('UPDATE debt_entries SET pays_id = ? WHERE id = ?', paysId, id)
      const after = this.debtEntry(id)!
      this.audit(this.debt(before.debt_id)!.couple_id, 'debt_entry', id, memberId, 'pair', before, after)
      return after
    })
  }
  confirmDebtEntry(id: number, memberId: number) {
    return this.tx(() => {
      const before = this.debtEntry(id)!
      this.run("UPDATE debt_entries SET status = 'active' WHERE id = ? AND status = 'pending'", id)
      const after = this.debtEntry(id)!
      this.audit(this.debt(before.debt_id)!.couple_id, 'debt_entry', id, memberId, 'confirm', before, after)
      return after
    })
  }
  /** soft delete · รายการจากสลิป → สลิปกลับไป "ไม่นับ" (กดนับใหม่ได้) */
  deleteDebtEntry(id: number, memberId: number, at: string) {
    return this.tx(() => {
      const before = this.debtEntry(id)
      if (!before || before.status === 'deleted') throw new Error('ไม่พบรายการ')
      this.run("UPDATE debt_entries SET status = 'deleted', deleted_by = ?, deleted_at = ? WHERE id = ?", memberId, at, id)
      if (before.slip_id) this.run('UPDATE slips SET ignored = 1 WHERE id = ?', before.slip_id)
      const after = this.debtEntry(id)!
      this.audit(this.debt(before.debt_id)!.couple_id, 'debt_entry', id, memberId, 'delete', before, after)
      return after
    })
  }

  // ---------- audit_log ----------
  audit(coupleId: number | null, entity: string, entityId: number | null, memberId: number | null, action: string, before: unknown, after: unknown) {
    // log การทำงานปกติ: เฉพาะ id / สตางค์ / member id — ห้ามชื่อ ข้อความ หรือข้อมูลสลิป
    const amt = ((after ?? before) as { amount_satang?: unknown } | null)?.amount_satang
    log.info(`${entity}_${action}`, { couple: coupleId, id: entityId, member: memberId, ...(typeof amt === 'number' ? { satang: amt } : {}) })
    this.run('INSERT INTO audit_log (couple_id, entity, entity_id, member_id, action, before_json, after_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
      coupleId, entity, entityId, memberId, action, before == null ? null : JSON.stringify(before), after == null ? null : JSON.stringify(after))
  }
  auditFor(entity: string, entityId: number) {
    return this.all<{ action: string; member_id: number | null; before_json: string | null; after_json: string | null }>('SELECT * FROM audit_log WHERE entity = ? AND entity_id = ? ORDER BY id', entity, entityId)
  }
}
