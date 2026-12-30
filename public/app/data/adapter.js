// @ts-check
// ชั้นข้อมูลของ mini app — interface เดียว สองตัวทำจริง:
//   ApiAdapter   คุยกับ server (/api/*) ด้วย LIFF ID token
//   LocalAdapter เก็บทุกอย่างใน storage ของเบราว์เซอร์ (โหมดเดโม ไม่มี server)
//
// เมธอด: me() · today() · days(month) · day(date) · expense(id) · addExpense(body) · updateExpense(id, patch)
//        deleteExpense(id) · saveSettings(patch) · settleQr() · slipImage(id)
//        deleteSettlement(id) · closeBalance() · countSlip(id) · dismissSlip(id) · wipeInfo() · wipeAll(confirm)
//        loans() · loan(id) · createLoan(body) · loanAction(id, confirm|reject|cancel|forgive) · addLoanPayment(id, body)
//        debts() · debt(id) · createDebt(body) · debtAction(id, confirm|reject|cancel|close) · saveDebt(id, patch)
//        addDebtEntry(id, body) · confirmDebtEntry(id, eid) · deleteDebtEntry(id, eid) · pairDebtEntry(id, eid, borrowId | null) · debtQr(id, amount) · debtSlip(slipId)
//        confirmLoanPayment(id, pid) · deleteLoanPayment(id, pid) · setLoanRemind(id, on) · loanQr(id)
import { dailyNet } from '#domain/balance.js'
import { effect, splitShares, treaterOf } from '#domain/split.js'
import { addDays, businessDay } from '#domain/time.js'
import { validateName } from '#domain/name.js'
import { bangkokDate } from '#domain/time.js'
import { dueIso, loanJson } from '#domain/loan.js'
import { debtBalance, debtJson, payable } from '#domain/debt.js'

export class ApiError extends Error {
  /** @param {number} status @param {string} message @param {string} [field] ช่องที่ผิด */
  constructor(status, message, field) {
    super(message)
    this.status = status
    this.field = field
  }
}

export class ApiAdapter {
  /**
   * @param {{ getToken: () => Promise<string>, fetch?: typeof fetch, base?: string, couple?: number | null,
   *   onUnauthorized?: () => Promise<unknown>, onOk?: () => void }} opts
   *   onUnauthorized: 401 → เข้าสู่ระบบใหม่ (ไม่ resolve = กำลัง redirect · throw = ยอมแพ้พร้อมข้อความ)
   */
  constructor(opts) {
    this.getToken = opts.getToken
    this.onUnauthorized = opts.onUnauthorized
    this.onOk = opts.onOk
    this.fetch = opts.fetch ?? globalThis.fetch.bind(globalThis)
    this.base = opts.base ?? ''
    this.couple = opts.couple ?? null
  }
  /** @param {string} method @param {string} path @param {unknown} [body] @param {boolean} [raw] */
  async call(method, path, body, raw = false) {
    const q = this.couple ? `${path.includes('?') ? '&' : '?'}couple=${this.couple}` : ''
    const res = await this.fetch(`${this.base}/api${path}${q}`, {
      method,
      headers: { authorization: `Bearer ${await this.getToken()}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (res.status === 401 && this.onUnauthorized) await this.onUnauthorized()
    if (res.ok) this.onOk?.()
    if (!res.ok) {
      let msg = `HTTP ${res.status}`
      /** @type {string | undefined} */
      let field
      try {
        const j = await res.json()
        msg = j.error ?? msg
        field = j.field
      } catch { /* ไม่ใช่ JSON */ }
      throw new ApiError(res.status, msg, field)
    }
    return raw ? res.blob() : res.json()
  }
  me() { return this.call('GET', '/me') }
  today() { return this.call('GET', '/today') }
  /** @param {string} month */
  days(month) { return this.call('GET', `/days?month=${encodeURIComponent(month)}`) }
  /** @param {string} date */
  day(date) { return this.call('GET', `/days/${encodeURIComponent(date)}`) }
  /** @param {number} id */
  expense(id) { return this.call('GET', `/expenses/${id}`) }
  /** @param {object} body */
  addExpense(body) { return this.call('POST', '/expenses', body) }
  /** @param {number} id @param {object} patch */
  updateExpense(id, patch) { return this.call('PATCH', `/expenses/${id}`, patch) }
  /** @param {number} id */
  deleteExpense(id) { return this.call('DELETE', `/expenses/${id}`) }
  /** @param {object} patch */
  saveSettings(patch) { return this.call('PATCH', '/settings', patch) }
  /** @param {number} id */
  deleteSettlement(id) { return this.call('DELETE', `/settlements/${id}`) }
  closeBalance() { return this.call('POST', '/settle/close') }
  /** @param {number} id สลิปที่ไม่นับ → นับเป็นค่าใช้จ่าย */
  countSlip(id) { return this.call('POST', `/slips/${id}/count`) }
  /** @param {number} id สลิปที่ไม่นับ → ลบออกจากรายการ */
  dismissSlip(id) { return this.call('POST', `/slips/${id}/dismiss`) }
  wipeInfo() { return this.call('GET', '/wipe') }
  /** @param {string} confirm ต้องเป็น "ลบ" */
  wipeAll(confirm) { return this.call('POST', '/wipe', { confirm }) }
  loans() { return this.call('GET', '/loans') }
  /** @param {number} id */
  loan(id) { return this.call('GET', `/loans/${id}`) }
  /** @param {object} body */
  createLoan(body) { return this.call('POST', '/loans', body) }
  /** @param {number} id @param {'confirm' | 'reject' | 'cancel' | 'forgive' | 'snooze'} op */
  loanAction(id, op) { return this.call('POST', `/loans/${id}/${op}`) }
  /** @param {number} id @param {boolean} on */
  setLoanRemind(id, on) { return this.call('PATCH', `/loans/${id}`, { remind: on }) }
  /** @param {number} id */
  async loanQr(id) {
    try { return URL.createObjectURL(await this.call('GET', `/loans/${id}/qr.png`, undefined, true)) } catch { return null }
  }
  /** @param {number} id @param {object} body */
  addLoanPayment(id, body) { return this.call('POST', `/loans/${id}/payments`, body) }
  /** @param {number} id @param {number} pid */
  confirmLoanPayment(id, pid) { return this.call('POST', `/loans/${id}/payments/${pid}/confirm`) }
  /** @param {number} id @param {number} pid */
  deleteLoanPayment(id, pid) { return this.call('DELETE', `/loans/${id}/payments/${pid}`) }
  /** สลิปเดิม → ค่าผ่อน @param {number} slipId */
  loanSlip(slipId) { return this.call('POST', `/slips/${slipId}/loan`) }
  /** ค่าผ่อนจากสลิป → เคลียร์ยอด @param {number} slipId */
  unloanSlip(slipId) { return this.call('POST', `/slips/${slipId}/unloan`) }
  debts() { return this.call('GET', '/debts') }
  /** @param {number} id */
  debt(id) { return this.call('GET', `/debts/${id}`) }
  /** @param {object} body */
  createDebt(body) { return this.call('POST', '/debts', body) }
  /** @param {number} id @param {'confirm' | 'reject' | 'cancel' | 'close'} op */
  debtAction(id, op) { return this.call('POST', `/debts/${id}/${op}`) }
  /** @param {number} id @param {{ remind?: boolean, remind_day?: number, target?: number | null }} patch */
  saveDebt(id, patch) { return this.call('PATCH', `/debts/${id}`, patch) }
  /** @param {number} id @param {object} body */
  addDebtEntry(id, body) { return this.call('POST', `/debts/${id}/entries`, body) }
  /** @param {number} id @param {number} eid */
  confirmDebtEntry(id, eid) { return this.call('POST', `/debts/${id}/entries/${eid}/confirm`) }
  /** @param {number} id @param {number} eid */
  deleteDebtEntry(id, eid) { return this.call('DELETE', `/debts/${id}/entries/${eid}`) }
  /** คืนรายการไหน · null = คืนเป็นก้อน @param {number} id @param {number} eid @param {number | null} pays */
  pairDebtEntry(id, eid, pays) { return this.call('PATCH', `/debts/${id}/entries/${eid}`, { pays }) }
  /** @param {number} id @param {number} amount สตางค์ */
  async debtQr(id, amount) {
    try { return URL.createObjectURL(await this.call('GET', `/debts/${id}/qr.png?amount=${amount}`, undefined, true)) } catch { return null }
  }
  /** สลิปเดิม → บัญชียืม @param {number} slipId */
  debtSlip(slipId) { return this.call('POST', `/slips/${slipId}/debt`) }
  /** @returns {Promise<string | null>} object URL ของรูป QR */
  async settleQr() {
    try { return URL.createObjectURL(await this.call('GET', '/settle/qr.png', undefined, true)) } catch { return null }
  }
  /** @param {number} slipId */
  async slipImage(slipId) {
    try { return URL.createObjectURL(await this.call('GET', `/slips/${slipId}/image`, undefined, true)) } catch { return null }
  }
}

/**
 * @typedef {{ id: number, merchant: string, amount: number, paid_by: number, split_mode: string, ratio: number | null,
 *   day: string, occurred_at: string, source: string, slip_id: number | null, category: string | null, status: string, created_by: number, treated_by?: number | null }} LocalExpense
 * @typedef {{ members: { id: number, display_name: string, promptpay_id: string | null, bank_names: string[] }[],
 *   settings: { settle_time: string, min_transfer: number, default_split: string, ai_daily_cap: number, slip_retention_days: number },
 *   expenses: LocalExpense[], settlements: { id: number, from: number, to: number, amount: number, day: string, kind?: string }[],
 *   settled_days: string[], audit: { entity_id: number, action: string, member_id: number }[], seq: number, me: number }} LocalState
 */

/** โหมดเดโม: state ทั้งหมดอยู่ใน storage (localStorage หรือ Map ในเทสต์) */
export class LocalAdapter {
  /**
   * @param {{ storage: { getItem(k: string): string | null, setItem(k: string, v: string): void, removeItem(k: string): void },
   *   seed: () => LocalState, now?: () => number, key?: string }} opts
   */
  constructor(opts) {
    this.storage = opts.storage
    this.seed = opts.seed
    this.now = opts.now ?? Date.now
    this.key = opts.key ?? 'harnkan-demo'
  }
  /** @returns {LocalState} */
  load() {
    try {
      const raw = this.storage.getItem(this.key)
      if (raw) return JSON.parse(raw)
    } catch { /* storage ใช้ไม่ได้ → เริ่มจาก seed */ }
    const s = this.seed()
    this.save(s)
    return s
  }
  /** @param {LocalState} s */
  save(s) {
    try { this.storage.setItem(this.key, JSON.stringify(s)) } catch { /* private mode: ข้อมูลหายเมื่อปิดหน้า */ }
  }
  reset() {
    try { this.storage.removeItem(this.key) } catch { /* ignore */ }
    return this.load()
  }
  get state() { return this.load() }
  get todayDay() { return businessDay(this.now(), this.state.settings.settle_time) }

  /** @param {LocalState} s @param {LocalExpense} e */
  toJson(s, e) {
    const payer = /** @type {0 | 1} */ (s.members.findIndex((m) => m.id === e.paid_by))
    const shares = splitShares(e.amount, /** @type {any} */ (e.split_mode), payer, e.id, e.ratio ?? 50)
    return { ...e, payer, shares, effect: effect(payer, shares), treated_by: treaterOf(/** @type {any} */ (e.split_mode), e.paid_by, e.treated_by) }
  }
  /** @param {LocalState} s @param {string} day */
  dayNet(s, day) {
    const expenses = s.expenses.filter((e) => e.status === 'active' && e.day === day).map((e) => this.toJson(s, e))
    const settlements = s.settlements.filter((x) => x.day === day).map((x) => ({ from: /** @type {0 | 1} */ (s.members.findIndex((m) => m.id === x.from)), amount: x.amount }))
    return { expenses, settlements, net: dailyNet({ expenses, settlements }) }
  }
  /** ยอดยกมา = ผลรวมของวันก่อนหน้าที่ยังไม่ปิด @param {LocalState} s @param {string} day */
  carried(s, day) {
    const days = new Set([...s.expenses.map((e) => e.day), ...s.settlements.map((x) => x.day)])
    let c = 0
    for (const d of days) if (d < day && !s.settled_days.includes(d)) c += this.dayNet(s, d).net
    return c
  }

  async me() {
    const s = this.state
    return { me: s.me, couple_id: 1, members: s.members, settings: s.settings, today: this.todayDay, has_loans: (s.loans ?? []).some((l) => l.status !== 'cancelled'),
      has_debts: (s.debts ?? []).some((d) => d.status !== 'cancelled'), debt_lender: (s.debts ?? []).find((d) => d.status === 'active')?.lender ?? null, loan_title: (s.loans ?? []).find((l) => l.status === 'active')?.title ?? null }
  }
  async today() {
    const s = this.state
    const day = this.todayDay
    const d = this.dayNet(s, day)
    const carried = this.carried(s, day)
    const net = d.net + carried
    const from = net > 0 ? 1 : 0
    const to = 1 - from
    return {
      day, net, carried_in: carried, adjustments: 0, expenses: d.expenses, settlements: s.settlements.filter((x) => x.day === day), ignored_slips: [],
      pending: net ? { amount: Math.abs(net), from: s.members[from].id, to: s.members[to].id, promptpay_id: s.members[to].promptpay_id, summary_date: null } : null,
    }
  }
  /** @param {string} month */
  async days(month) {
    const s = this.state
    /** @type {Map<string, any>} */
    const out = new Map()
    for (const e of s.expenses) {
      if (e.status !== 'active' || !e.day.startsWith(month)) continue
      const x = out.get(e.day) ?? { date: e.day, bills: 0, spent: 0, net: 0, action: null, settled: s.settled_days.includes(e.day) }
      x.bills++
      x.spent += e.amount
      out.set(e.day, x)
    }
    for (const x of out.values()) {
      x.net = this.dayNet(s, x.date).net
      x.action = x.date < this.todayDay ? (x.net ? 'request' : 'zero') : null
    }
    return { month, days: [...out.values()].sort((a, b) => a.date.localeCompare(b.date)) }
  }
  /** @param {string} date */
  async day(date) {
    const s = this.state
    return { date, expenses: this.dayNet(s, date).expenses, settlements: s.settlements.filter((x) => x.day === date), summary: null }
  }
  /** @param {number} id */
  async expense(id) {
    const s = this.state
    const e = s.expenses.find((x) => x.id === id)
    if (!e) throw new ApiError(404, 'ไม่พบรายการ')
    return { expense: this.toJson(s, e), audit: s.audit.filter((a) => a.entity_id === id) }
  }
  /** @param {any} b */
  async addExpense(b) {
    const s = this.state
    if (!Number.isInteger(b.amount) || b.amount <= 0) throw new ApiError(400, 'amount ต้องเป็นสตางค์')
    /** @type {LocalExpense} */
    const e = {
      id: ++s.seq, merchant: b.merchant || 'ไม่ระบุ', amount: b.amount, paid_by: b.paid_by ?? s.me, split_mode: b.split_mode ?? s.settings.default_split,
      ratio: b.ratio ?? null, day: this.todayDay, occurred_at: new Date(this.now()).toISOString(), source: b.source ?? 'manual',
      slip_id: null, category: b.category ?? null, status: 'active', created_by: b.created_by ?? s.me,
    }
    e.treated_by = treaterOf(/** @type {any} */ (e.split_mode), e.paid_by, b.treated_by)
    s.expenses.push(e)
    s.audit.push({ entity_id: e.id, action: 'create', member_id: e.created_by })
    this.save(s)
    return { expense: this.toJson(s, e) }
  }
  /** @param {number} id @param {any} p */
  async updateExpense(id, p) {
    const s = this.state
    const e = s.expenses.find((x) => x.id === id && x.status === 'active')
    if (!e) throw new ApiError(404, 'ไม่พบรายการ')
    if (p.merchant !== undefined) e.merchant = p.merchant
    if (p.amount !== undefined) e.amount = p.amount
    if (p.split_mode !== undefined) e.split_mode = p.split_mode
    if (p.ratio !== undefined) e.ratio = p.ratio
    if (p.paid_by !== undefined) e.paid_by = p.paid_by
    // เหมือน server: ไม่ส่ง treated_by แต่เปลี่ยนโหมด = ล้างคนเลี้ยง
    e.treated_by = treaterOf(/** @type {any} */ (e.split_mode), e.paid_by, p.treated_by !== undefined ? p.treated_by : p.split_mode !== undefined ? null : e.treated_by)
    s.audit.push({ entity_id: id, action: 'update', member_id: s.me })
    this.save(s)
    return { expense: this.toJson(s, e) }
  }
  /** @param {number} id */
  async deleteExpense(id) {
    const s = this.state
    const e = s.expenses.find((x) => x.id === id && x.status === 'active')
    if (!e) throw new ApiError(404, 'ไม่พบรายการ')
    e.status = 'deleted'
    s.audit.push({ entity_id: id, action: 'delete', member_id: s.me })
    this.save(s)
    return { expense: this.toJson(s, e) }
  }
  /** บันทึกการโอน (เดโม: จากแชทจำลอง) @param {number} from @param {number} to @param {number} amount */
  async addSettlement(from, to, amount) {
    const s = this.state
    s.settlements.push({ id: ++s.seq, from, to, amount, day: this.todayDay })
    this.save(s)
    return this.today()
  }
  /** @param {any} p */
  async saveSettings(p) {
    const s = this.state
    if (p.display_name !== undefined) {
      const r = validateName(p.display_name, s.members.filter((m) => m.id !== s.me).map((m) => m.display_name))
      if (!r.ok) throw new ApiError(400, r.error, 'display_name')
      p = { ...p, display_name: r.name }
    }
    for (const k of ['settle_time', 'min_transfer', 'default_split', 'ai_daily_cap', 'slip_retention_days']) if (p[k] !== undefined) /** @type {any} */ (s.settings)[k] = p[k]
    const me = s.members.find((m) => m.id === s.me)
    if (me) for (const k of ['promptpay_id', 'bank_names', 'display_name']) if (p[k] !== undefined) /** @type {any} */ (me)[k] = p[k]
    this.save(s)
    return { settings: s.settings, members: s.members }
  }
  /** @param {number} id */
  async deleteSettlement(id) {
    const s = this.state
    const i = s.settlements.findIndex((x) => x.id === id)
    if (i < 0) throw new ApiError(404, 'ไม่พบรายการ')
    s.settlements.splice(i, 1)
    this.save(s)
    return { net: (await this.today()).net }
  }
  /** ปิดยอดเป็น 0 = บันทึกการโอนเท่ายอดตอนนี้ (ลบทีหลังได้) */
  async closeBalance() {
    const t = await this.today()
    if (!t.net) throw new ApiError(400, 'ยอดเป็น 0 อยู่แล้ว')
    const s = this.state
    const [from, to] = t.net > 0 ? [s.members[1], s.members[0]] : [s.members[0], s.members[1]]
    s.settlements.push({ id: ++s.seq, from: from.id, to: to.id, amount: Math.abs(t.net), day: this.todayDay, kind: 'manual_close' })
    this.save(s)
    return { amount: Math.abs(t.net), net_after: 0 }
  }
  /** @param {number} _id */
  async countSlip(_id) { throw new ApiError(404, 'เดโมไม่มีสลิป') }
  /** @param {number} _id */
  async dismissSlip(_id) { throw new ApiError(404, 'เดโมไม่มีสลิป') }
  async wipeInfo() {
    const s = this.state
    return { expenses: s.expenses.length, settlements: s.settlements.length, slips: 0, summaries: s.settled_days.length }
  }
  /** เดโม: กลับไปข้อมูลตัวอย่าง @param {string} confirm */
  async wipeAll(confirm) {
    if (confirm !== 'ลบ') throw new ApiError(400, 'ต้องพิมพ์คำว่า "ลบ" เพื่อยืนยัน')
    this.reset()
    return { ok: true }
  }
  async settleQr() { return null }
  /** @param {number} _id */
  async slipImage(_id) { return null }

  // ---------- หนี้ผ่อน (เดโม: ไม่ตรวจสิทธิ์สองฝ่าย ทุกปุ่มกดได้) ----------
  /** @param {any} s @param {any} l */
  loanOut(s, l) { return loanJson(l, (s.loan_payments ?? []).filter((p) => p.loan_id === l.id && p.status !== 'deleted'), bangkokDate(this.now())) }
  /** @param {number} id */
  findLoan(id) {
    const s = this.state
    const l = (s.loans ?? []).find((x) => x.id === id)
    if (!l) throw new ApiError(404, 'ไม่พบรายการผ่อน')
    return { s, l }
  }
  async loans() {
    const s = this.state
    return { loans: (s.loans ?? []).filter((l) => l.status !== 'cancelled').map((l) => this.loanOut(s, l)) }
  }
  /** @param {number} id */
  async loan(id) {
    const { s, l } = this.findLoan(id)
    return { loan: this.loanOut(s, l) }
  }
  /** @param {any} b */
  async createLoan(b) {
    const s = this.state
    s.loans ??= []
    s.loan_payments ??= []
    if (s.loans.some((l) => l.status === 'active')) throw new ApiError(409, 'มีรายการผ่อนที่ใช้อยู่แล้ว (รุ่นนี้มีได้ทีละ 1 รายการ)')
    const borrower = s.members.find((m) => m.id !== b.lender)
    if (!borrower || !Number.isInteger(b.installment) || b.installment <= 0 || !Number.isInteger(b.count) || b.count < 1) throw new ApiError(400, 'ข้อมูลไม่ครบ')
    const l = { id: ++s.seq, title: b.title || 'ยืมเงิน', lender: b.lender, borrower: borrower.id, principal_satang: b.principal, installment_satang: b.installment, count: b.count,
      first_due: b.first_due, status: 'draft', remind: 1, created_by: s.me, created_at: new Date(this.now()).toISOString(), confirmed_at: null, closed_at: null, cancelled_at: null, forgiven_at: null }
    s.loans.push(l)
    if (b.prior_count > 0) s.loan_payments.push({ id: ++s.seq, loan_id: l.id, slip_id: null, amount_satang: b.prior_count * b.installment, paid_at: dueIso(b.first_due, b.prior_count), source: 'prior', status: 'active', created_by: s.me })
    this.save(s)
    return { loan: this.loanOut(s, l), message: 'สร้างแล้ว (เดโม: กดยืนยันแทนอีกฝ่ายได้)' }
  }
  /** @param {number} id @param {'confirm' | 'reject' | 'cancel' | 'forgive' | 'snooze'} op */
  async loanAction(id, op) {
    const { s, l } = this.findLoan(id)
    const at = new Date(this.now()).toISOString()
    if (op === 'snooze' && l.status === 'active') l.snooze_until = addDays(bangkokDate(this.now()), 7)
    else if (op === 'confirm' && l.status === 'draft') Object.assign(l, { status: 'active', confirmed_at: at })
    else if (op === 'reject' || op === 'cancel') Object.assign(l, { status: 'cancelled', cancelled_at: at })
    else if (op === 'forgive' && l.status === 'active') Object.assign(l, { status: 'closed', closed_at: at, forgiven_at: at })
    this.syncLoan(s, l)
    this.save(s)
    return { loan: this.loanOut(s, l) }
  }
  /** @param {number} id @param {boolean} on */
  async setLoanRemind(id, on) {
    const { s, l } = this.findLoan(id)
    l.remind = on ? 1 : 0
    this.save(s)
    return { loan: this.loanOut(s, l) }
  }
  /** @param {number} _id */
  async loanQr(_id) { return null }
  /** @param {any} s @param {any} l */
  syncLoan(s, l) {
    const v = this.loanOut(s, l)
    if (l.status === 'active' && v.paid >= v.total) Object.assign(l, { status: 'closed', closed_at: new Date(this.now()).toISOString() })
    else if (l.status === 'closed' && !l.forgiven_at && v.paid < v.total) Object.assign(l, { status: 'active', closed_at: null })
  }
  /** @param {number} id @param {any} b */
  async addLoanPayment(id, b) {
    const { s, l } = this.findLoan(id)
    if (l.status !== 'active') throw new ApiError(409, 'บันทึกจ่ายได้เฉพาะรายการที่กำลังผ่อน')
    if (!Number.isInteger(b.amount) || b.amount <= 0) throw new ApiError(400, 'amount ต้องเป็นสตางค์')
    const paidAt = b.paid_on ? new Date(Date.parse(`${b.paid_on}T12:00:00+07:00`)).toISOString() : new Date(this.now()).toISOString()
    s.loan_payments.push({ id: ++s.seq, loan_id: id, slip_id: null, amount_satang: b.amount, paid_at: paidAt, source: 'manual', status: 'active', created_by: s.me })
    this.syncLoan(s, l)
    this.save(s)
    return { loan: this.loanOut(s, l) }
  }
  /** @param {number} id @param {number} _pid */
  async confirmLoanPayment(id, _pid) { return this.loan(id) }
  /** @param {number} _id */
  async loanSlip(_id) { throw new ApiError(404, 'เดโมไม่มีสลิป') }
  /** @param {number} _id */
  async unloanSlip(_id) { throw new ApiError(404, 'เดโมไม่มีสลิป') }
  /** @param {number} id @param {number} pid */
  async deleteLoanPayment(id, pid) {
    const { s, l } = this.findLoan(id)
    const p = s.loan_payments.find((x) => x.id === pid && x.loan_id === id)
    if (!p) throw new ApiError(404, 'ไม่พบค่าผ่อน')
    p.status = 'deleted'
    this.syncLoan(s, l)
    this.save(s)
    return { loan: this.loanOut(s, l) }
  }

  // ---------- บัญชียืมสะสม (เดโม: ไม่ตรวจสิทธิ์สองฝ่าย ทุกปุ่มกดได้) ----------
  /** @param {any} s @param {any} d */
  debtOut(s, d) { return debtJson(d, (s.debt_entries ?? []).filter((e) => e.debt_id === d.id), bangkokDate(this.now())) }
  /** @param {number} id */
  findDebt(id) {
    const s = /** @type {any} */ (this.state)
    const d = (s.debts ?? []).find((x) => x.id === id)
    if (!d) throw new ApiError(404, 'ไม่พบบัญชียืม')
    return { s, d }
  }
  /** @param {any} s @param {any} d */
  saved(s, d, message = 'บันทึกแล้ว') {
    this.save(s)
    return { debt: this.debtOut(s, d), message }
  }
  async debts() {
    const s = /** @type {any} */ (this.state)
    return { debts: (s.debts ?? []).filter((d) => d.status !== 'cancelled').map((d) => this.debtOut(s, d)) }
  }
  /** @param {number} id */
  async debt(id) {
    const { s, d } = this.findDebt(id)
    return { debt: this.debtOut(s, d) }
  }
  /** @param {any} b */
  async createDebt(b) {
    const s = /** @type {any} */ (this.state)
    s.debts ??= []
    s.debt_entries ??= []
    if (s.debts.some((d) => d.status === 'active')) throw new ApiError(409, 'มีบัญชียืมที่ใช้อยู่แล้ว (มีได้ทีละ 1 บัญชี)')
    if (!Number.isInteger(b.opening) || b.opening < 0) throw new ApiError(400, 'ยอดยกมาไม่ถูกต้อง')
    const at = new Date(this.now()).toISOString()
    const d = { id: ++s.seq, lender: b.lender, borrower: s.members.find((m) => m.id !== b.lender).id, status: 'active', remind: 1, remind_day: b.remind_day ?? 1, target_satang: b.target ?? null, created_by: s.me, created_at: at }
    s.debts.push(d)
    if (b.opening) s.debt_entries.push({ id: ++s.seq, debt_id: d.id, kind: 'opening', amount_satang: b.opening, note: null, occurred_at: at, slip_id: null, status: 'active', created_by: s.me })
    return this.saved(s, d, 'เปิดบัญชีแล้ว (เดโม: ข้ามขั้นที่อีกฝ่ายกดยืนยัน)')
  }
  /** @param {number} id @param {'confirm' | 'reject' | 'cancel' | 'close'} op */
  async debtAction(id, op) {
    const { s, d } = this.findDebt(id)
    d.status = op === 'confirm' ? 'active' : op === 'close' ? 'closed' : 'cancelled'
    return this.saved(s, d)
  }
  /** @param {number} id @param {any} p */
  async saveDebt(id, p) {
    const { s, d } = this.findDebt(id)
    if (p.remind !== undefined) d.remind = p.remind ? 1 : 0
    if (p.remind_day !== undefined) d.remind_day = p.remind_day
    if (p.target !== undefined) d.target_satang = p.target
    return this.saved(s, d)
  }
  /** @param {number} id @param {any} b */
  async addDebtEntry(id, b) {
    const { s, d } = this.findDebt(id)
    if (d.status !== 'active') throw new ApiError(409, 'บัญชียืมนี้ยังไม่เริ่มหรือปิดไปแล้ว')
    if (!Number.isInteger(b.amount) || b.amount <= 0) throw new ApiError(400, 'amount ต้องเป็นสตางค์')
    if (b.kind === 'repay' && b.amount > debtBalance(s.debt_entries.filter((e) => e.debt_id === id))) throw new ApiError(409, 'ยอดคืนมากกว่ายอดคงเหลือ')
    const same = b.kind === 'repay' ? payable(s.debt_entries.filter((e) => e.debt_id === id), b.amount) : []
    const today = bangkokDate(this.now())
    const at = b.date && b.date !== today ? Date.parse(`${b.date}T12:00:00+07:00`) : this.now()
    s.debt_entries.push({ id: ++s.seq, debt_id: id, kind: b.kind, amount_satang: b.amount, note: b.note || null, occurred_at: new Date(at).toISOString(), slip_id: null, status: 'active', created_by: b.created_by ?? s.me, pays_id: same.length === 1 ? same[0].id : null })
    return this.saved(s, d)
  }
  /** @param {number} id @param {number} _eid */
  async confirmDebtEntry(id, _eid) { return this.debt(id) }
  /** @param {number} id @param {number} eid */
  async deleteDebtEntry(id, eid) {
    const { s, d } = this.findDebt(id)
    const e = s.debt_entries.find((x) => x.id === eid && x.debt_id === id)
    if (!e || e.kind === 'opening') throw new ApiError(404, 'ไม่พบรายการ')
    Object.assign(e, { status: 'deleted', deleted_by: s.me })
    return this.saved(s, d)
  }
  /** @param {number} id @param {number} eid @param {number | null} pays */
  async pairDebtEntry(id, eid, pays) {
    const { s, d } = this.findDebt(id)
    const e = s.debt_entries.find((x) => x.id === eid && x.debt_id === id)
    if (!e) throw new ApiError(404, 'ไม่พบรายการ')
    e.pays_id = pays
    return this.saved(s, d)
  }
  /** @param {number} _id @param {number} _amount */
  async debtQr(_id, _amount) { return null }
  /** @param {number} _id */
  async debtSlip(_id) { throw new ApiError(404, 'เดโมไม่มีสลิป') }
}

