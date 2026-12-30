import { rmSync } from 'node:fs'
import { join } from 'node:path'
import type { Ctx } from '../app.ts'
import type { Couple, Summary } from '../db/repo.ts'
import { decide } from '../domain/balance.js'
import { formatBaht } from '../domain/money.js'
import { addDays, bangkokDate, businessDay, summaryDay } from '../domain/time.js'
import { appUrl, summaryCard, thaiDate } from '../line/flex.ts'
import { makeQrPng } from '../promptpay/qr.ts'
import { log } from '../log.ts'
import { runDebtReminders } from './debtReminders.ts'
import { runLoanReminders } from './loanReminders.ts'

export type SummaryResult = { coupleId: number; date: string; action: 'zero' | 'carry' | 'request' | 'skip'; pushed: boolean }

/** หัวข้อสรุปที่บอกวันที่เสมอ · "วันนี้" ใช้กับวันที่ตรงกับวันนี้ (เวลาไทย) เท่านั้น */
export function summaryTitle(date: string, now: number) {
  return date === bangkokDate(now) ? `สรุปวันนี้ (${thaiDate(date)})` : `สรุปย้อนหลัง ${thaiDate(date)}`
}

/**
 * สรุปยอดของคู่เดียว · launchd รันทุก SUMMARY_EVERY_MIN นาที → สรุปเมื่อเลยเวลาสรุปของคู่แล้ว (summaryDay) และวันนั้นยังไม่มีสรุป
 * idempotent: มีแถวของวันนั้นแล้วไม่ส่งซ้ำ (ยกเว้น push รอบก่อนล้ม)
 */
export async function summarizeCouple(ctx: Ctx, couple: Couple): Promise<SummaryResult> {
  const { repo } = ctx
  const members = repo.members(couple.id)
  const date = summaryDay(ctx.now(), couple.settle_time)
  const skip = { coupleId: couple.id, date, action: 'skip' as const, pushed: false }
  if (members.length < 2) return skip
  // ไม่สรุปวันก่อนคู่ถูกสร้าง (เช่นหลังลบข้อมูลทั้งหมด) · ไม่ย้อนไปสรุปวันที่เก่ากว่าสรุปล่าสุด (เพิ่งเลื่อนเวลาสรุป)
  const first = businessDay(Date.parse(couple.created_at), couple.settle_time)
  if (date < first) return skip
  const latest = repo.latestSummary(couple.id)?.date
  if ((latest ?? '') > date) return skip
  // วันที่ขาดสรุป (เครื่องหลับข้ามเวลาสรุปหลายรอบ) → สรุปเงียบเป็น "ทบ" ให้ยอดยกต่อกันครบ แล้วส่งการ์ดเฉพาะวันล่าสุด (ยอดยกมารวมไว้แล้ว)
  // ไม่ทำ = รายการของวันที่ขาดหลุดจากยอด เพราะ ledger ยกยอดจากสรุปล่าสุดเท่านั้น
  for (let d = latest ? addDays(latest, 1) : first; d < date; d = addDays(d, 1)) {
    const l = repo.ledger(couple.id, d)
    repo.createSummary({ coupleId: couple.id, date: d, net: l.net, carriedIn: l.carriedIn, action: 'carry', createdAt: new Date(ctx.now()).toISOString() })
  }

  let s = repo.summary(couple.id, date)
  const ledger = repo.ledger(couple.id, date)
  if (!s) {
    const d = decide(ledger.net, couple.min_transfer)
    s = repo.createSummary({ coupleId: couple.id, date, net: ledger.net, carriedIn: ledger.carriedIn, action: d.action, createdAt: new Date(ctx.now()).toISOString() })
    if (!s) return skip // มีอีก process สร้างไปก่อน
  } else if (s.sent_message_id || s.action === 'carry' || (s.action === 'zero' && !ledger.expenses.length)) {
    return skip
  }
  const title = summaryTitle(date, ctx.now())

  if (s.action === 'carry') return { coupleId: couple.id, date, action: 'carry', pushed: false }
  if (s.action === 'zero') {
    // ไม่มีรายการเลยทั้งวัน → ไม่ push (ประหยัดโควตา ไม่รบกวน)
    if (!ledger.expenses.length) return { coupleId: couple.id, date, action: 'zero', pushed: false }
    const id = await ctx.line.push(couple.line_group_id, [{ type: 'text', text: `${title}: ไม่มีใครติดใคร 🎉` }])
    repo.updateSummary(s.id, { sent_message_id: id ?? 'sent' })
    return { coupleId: couple.id, date, action: 'zero', pushed: true }
  }

  if (s.settled) return skip // push รอบก่อนล้มแล้วโอนกันไปก่อนส่งซ้ำ
  await sendCard(ctx, couple, s, title, ledger.expenses.length)
  return { coupleId: couple.id, date, action: 'request', pushed: true }
}

/** push การ์ดยอดของสรุปล่าสุด ตามยอดที่ต้องโอนจริงตอนนี้ (owed) พร้อม QR · ยอดเหลือ 0 = ข้อความ */
async function sendCard(ctx: Ctx, couple: Couple, s: Summary, title: string, bills: number, note?: string) {
  const { repo } = ctx
  const members = repo.members(couple.id)
  const d = decide(repo.owed(s), couple.min_transfer)
  // สร้าง QR ใหม่ทุกครั้งที่ส่ง — ยอดอาจเปลี่ยนไปแล้วตั้งแต่ใบก่อน
  if (s.qr_token) {
    rmSync(join(ctx.cfg.dataDir, 'qr', `${s.qr_token}.png`), { force: true })
    repo.updateSummary(s.id, { qr_token: null })
  }
  if (d.action === 'zero') {
    const id = await ctx.line.push(couple.line_group_id, [{ type: 'text', text: `${title}: ไม่มีใครติดใคร 🎉${note ? ` ไม่ต้องโอน · ${note}` : ''}` }])
    return void repo.updateSummary(s.id, { sent_message_id: id ?? 'sent' })
  }
  const from = members[d.from]
  const to = members[d.to]
  let qrUrl: string | null = null
  if (to.promptpay_id) {
    const token = await makeQrPng(ctx.cfg.dataDir, to.promptpay_id, d.amount)
    repo.updateSummary(s.id, { qr_token: token })
    qrUrl = `${ctx.cfg.publicBaseUrl}/qr/${token}.png`
  }
  const card = summaryCard({ summaryId: s.id, title, amount: d.amount, from, to, bills, carriedIn: s.carried_in, qrUrl, appLink: appUrl(ctx.cfg.liffId, '/settle'), note })
  const id = await ctx.line.push(couple.line_group_id, [card])
  repo.updateSummary(s.id, { sent_message_id: id ?? 'sent' })
}

/**
 * รัน fn (คำสั่งที่อาจแก้รายการ) · ถ้าทำให้เกิดยอดปรับปรุงและการ์ดสรุปล่าสุดยังรอโอน → ส่งการ์ด + QR ยอดใหม่แทนใบเดิม
 * (LINE แก้การ์ดที่ส่งแล้วไม่ได้) · ดูที่ยอดปรับปรุง ไม่ใช่ owed เพราะการโอนก็เปลี่ยน owed · ส่งไม่ได้ = log อย่างเดียว การแก้สำเร็จไปแล้ว
 */
export async function withFreshCard<T>(ctx: Ctx, couple: Couple, fn: () => Promise<T>): Promise<T> {
  const { repo } = ctx
  const day = () => repo.dayOf(couple, ctx.now())
  const before = repo.adjustmentsSum(couple.id, day())
  const open = repo.openSummary(couple.id)
  const was = open ? repo.owed(open) : 0
  const out = await fn()
  const s = repo.openSummary(couple.id)
  if (!s || repo.adjustmentsSum(couple.id, day()) === before || s.action !== 'request') return out
  try {
    // การ์ดแรกยังส่งไม่สำเร็จ → งานสรุปรอบถัดไปส่งยอดใหม่ให้เอง
    if (s.sent_message_id) await sendCard(ctx, couple, s, `ยอดใหม่หลังแก้รายการ (สรุป ${thaiDate(s.date)})`, repo.expensesByDay(couple.id, s.date).length,
      was ? `แทนการ์ดเดิม ${formatBaht(Math.abs(was))} · อย่าใช้ QR ใบเก่า` : undefined)
  } catch (e) {
    log.error('card_refresh_failed', { couple: couple.id, message: (e as Error).message })
  }
  return out
}

export async function runSummary(ctx: Ctx): Promise<SummaryResult[]> {
  const out: SummaryResult[] = []
  for (const c of ctx.repo.allCouples()) {
    try {
      out.push(await summarizeCouple(ctx, c))
    } catch (e) {
      log.error('summary_error', { couple: c.id, message: (e as Error).message })
    }
  }
  return out
}

/** รอบ job:summary: สรุปยอด + เตือนค่างวด (B24) · แต่ละงาน try/catch ของตัวเอง ล้มอันหนึ่งไม่ทำให้อีกอันไม่รัน */
export async function runJobs(ctx: Ctx) {
  let summary: SummaryResult[] | null = null
  let loans: { sent: number } | null = null
  let debts: { sent: number } | null = null
  try {
    summary = await runSummary(ctx)
  } catch (e) {
    log.error('summary_job_error', { message: (e as Error).message })
  }
  try {
    loans = await runLoanReminders(ctx)
  } catch (e) {
    log.error('loan_reminder_job_error', { message: (e as Error).message })
  }
  try {
    debts = await runDebtReminders(ctx)
  } catch (e) {
    log.error('debt_reminder_job_error', { message: (e as Error).message })
  }
  return { summary, loans, debts }
}

if (process.argv[1]?.endsWith('summary.ts')) {
  const { bootstrap } = await import('../app.ts')
  const ctx = bootstrap()
  const res = await runJobs(ctx)
  log.info('summary_done', { results: res.summary, loans: res.loans, debts: res.debts })
  console.log(JSON.stringify({ job: 'summary', results: res.summary, loans: res.loans, debts: res.debts }))
}
