import { rmSync } from 'node:fs'
import { join } from 'node:path'
import type { Ctx } from '../app.ts'
import type { Couple, Expense, Member, Slip } from '../db/repo.ts'
import { formatBaht } from '../domain/money.js'
import type { SplitMode } from '../domain/split.js'
import { bangkokDate, bangkokTime } from '../domain/time.js'
import type { Message } from '../line/client.ts'
import { appUrl, expenseCard, netText } from '../line/flex.ts'
import type { LineEvent } from '../line/router.ts'
import { nudge } from '../onboard.ts'
import { dupNote } from '../dup.ts'
import { recordSettlement } from '../settle.ts'
import { classify, PENDING_ANSWER_HOURS, PERSON_MERCHANT, SELF_MERCHANT, STALE_SLIP_HOURS } from './classify.ts'
import type { Classified } from './classify.ts'
import { readSlipQr } from './qr.ts'
import { saveSlipImage } from './store.ts'
import { log } from '../log.ts'
import type { SlipAi } from './vision.ts'
import { debtFor, debtSlipReply, recordDebtSlip } from './debtslip.ts'
import type { SettleFix, Targets } from './loanslip.ts'
import { addSlipPayment, askCard, choiceCard, DEBT_LABEL, LOAN_ASK, loanFor, loanPaidCard, loanSlipReply, pb, reverseLoan, settleCard } from './loanslip.ts'

type Who = { couple: Couple; member: Member; members: Member[] }

async function replyText(ctx: Ctx, ev: LineEvent, text: string, extra: Record<string, unknown> = {}) {
  if (ev.replyToken) await ctx.line.reply(ev.replyToken, [{ type: 'text', text, ...extra }])
}

const dupText = (createdAt: string) => `สลิปนี้บันทึกแล้วเมื่อ ${bangkokTime(Date.parse(createdAt))} 👌`
const ASK_AMOUNT = 'อ่านยอดจากรูปไม่ออก 🙏 พิมพ์ยอดที่ถูกได้เลย เช่น 90'

/** เริ่มวันตามเวลาไทย เป็น ISO UTC (ใช้นับงบ AI รายวัน) */
function bangkokMidnightIso(ms: number) {
  return new Date(Date.parse(`${bangkokDate(ms)}T00:00:00+07:00`)).toISOString()
}

/** รูปเข้ามา → ถอด QR กันซ้ำ → เก็บรูป → AI อ่าน → จัดประเภท → บันทึก/ถามกลับ */
export async function onImage(ctx: Ctx, ev: LineEvent, who: Who): Promise<Slip | null> {
  const { repo } = ctx
  const buf = await ctx.line.getContent(ev.message!.id)
  const qr = await readSlipQr(buf)
  if (qr) {
    const dup = repo.slipByTransRef(qr.transRef)
    if (dup) return void (await reply(ctx, ev, resent(ctx, who, dup))), null
  }
  const imagePath = saveSlipImage(ctx.cfg.dataDir, who.couple.id, bangkokDate(ctx.now()), buf)
  let slip: Slip
  try {
    slip = repo.createSlip({
      couple_id: who.couple.id, member_id: who.member.id, image_path: imagePath,
      qr_trans_ref: qr?.transRef ?? null, bank: qr?.sendingBank ?? null, status: 'pending', created_at: new Date(ctx.now()).toISOString(),
    })
  } catch (e) {
    // ส่งสลิปเดียวกันพร้อมกันสองครั้ง → unique constraint
    const dup = qr && repo.slipByTransRef(qr.transRef)
    if (dup) {
      rmSync(join(ctx.cfg.dataDir, imagePath), { force: true })
      await replyText(ctx, ev, dupText(dup.created_at))
      return null
    }
    throw e
  }

  const cap = who.couple.ai_daily_cap ?? ctx.cfg.aiDailyCap
  if (repo.aiCountSince(who.couple.id, bangkokMidnightIso(ctx.now())) >= cap) {
    repo.updateSlip(slip.id, { status: 'done' })
    log.info('slip_read', { slip: slip.id, qr: qr ? 'yes' : 'no', ai: 'no', cap })
    await replyText(ctx, ev, `วันนี้อ่านสลิปครบ ${cap} รูปแล้ว 🙏 พิมพ์ยอดแทนได้เลย เช่น "กาแฟ 90"`)
    return repo.slip(slip.id)!
  }

  let ai: SlipAi
  try {
    ai = await ctx.slips.read(buf)
  } catch (e) {
    log.error('slip_ai_error', { slip: slip.id, message: (e as Error).message })
    log.info('slip_read', { slip: slip.id, qr: qr ? 'yes' : 'no', ai: 'no' })
    repo.updateSlip(slip.id, { status: 'await_amount', kind: 'expense' })
    await replyText(ctx, ev, ASK_AMOUNT)
    return repo.slip(slip.id)!
  }
  repo.updateSlip(slip.id, {
    ai_json: JSON.stringify(ai), amount_satang: ai.amount === null ? null : Math.round(ai.amount * 100),
    sender_name: ai.sender_name, receiver_name: ai.receiver_name, confidence: ai.confidence,
  })

  log.info('slip_read', { slip: slip.id, qr: qr ? 'yes' : 'no', ai: 'yes', confidence: ai.confidence })

  let c = classify(ai, who.member, who.members, { now: ctx.now(), staleHours: who.couple.stale_slip_hours ?? STALE_SLIP_HOURS })
  // B23: สลิปค่าผ่อน (ผู้ผ่อน → ผู้ให้ยืม) ระหว่างหนี้ active ไม่ถามสลิปเก่า · ใช้เวลาบนสลิปเป็นวันจ่าย
  if (c.kind === 'stale') {
    const loose = classify(ai, who.member, who.members)
    if (loanFor(ctx, who.couple.id, loose) || debtFor(ctx, who.couple.id, loose)) c = loose
  }
  log.info('slip_classified', { slip: slip.id, rule: 'rule' in c ? c.rule : c.kind, pending: c.kind === 'stale' })
  if (c.kind === 'ignore' && !qr) {
    // รูปทั่วไปในแชท → เงียบ และไม่เก็บรูป
    rmSync(join(ctx.cfg.dataDir, imagePath), { force: true })
    repo.updateSlip(slip.id, { status: 'done', kind: 'unknown', image_path: null })
    return repo.slip(slip.id)!
  }
  if (c.kind === 'ignore' || c.kind === 'ask_amount') {
    repo.updateSlip(slip.id, { status: 'await_amount', kind: 'expense' })
    await replyText(ctx, ev, ASK_AMOUNT)
    return repo.slip(slip.id)!
  }
  if (c.kind === 'stale') {
    // กรณีเดียวที่ถามก่อนบันทึก: ยังไม่กระทบยอดจนกว่าจะตอบ
    repo.updateSlip(slip.id, { rule: 'stale' })
    await reply(ctx, ev, [staleAsk(who, slip.id, ai, c.amount)])
    return repo.slip(slip.id)!
  }
  await reply(ctx, ev, afterClassify(ctx, who, repo.updateSlip(slip.id, { rule: c.rule }), c))
  return repo.slip(slip.id)!
}

const btn = (label: string, data: string) => ({ type: 'action', action: { type: 'postback', label: label.slice(0, 20), data, displayText: label } })

async function reply(ctx: Ctx, ev: LineEvent, messages: Message[]) {
  if (ev.replyToken && messages.length) await ctx.line.reply(ev.replyToken, messages)
}

/** จัดประเภทแล้ว: ยอดไม่แน่ใจ → ถามยอด (ของเดิม B07) · ไม่งั้นบันทึกทันที */
function afterClassify(ctx: Ctx, who: Who, slip: Slip, c: Exclude<Classified, { kind: 'ignore' | 'ask_amount' | 'stale' }>): Message[] {
  ctx.repo.updateSlip(slip.id, { kind: c.kind === 'settlement' ? 'settlement' : c.kind === 'expense' ? 'expense' : 'unknown' })
  if (!c.ask) return finalizeSlip(ctx, who, ctx.repo.slip(slip.id)!, c.amount)
  return [amountAsk(slip.id, c.amount)]
}
const amountAsk = (id: number, amount: number): Message => ({
  type: 'text', text: `อ่านได้ ${formatBaht(amount)} แต่ไม่ค่อยแน่ใจ ถูกไหม?`,
  quickReply: { items: [btn(`ใช่ ${formatBaht(amount)}`, `slip:${id}:ok`), btn('แก้ยอด', `slip:${id}:edit`)] },
})
const staleAsk = (who: Who, id: number, ai: SlipAi | null, amount: number): Message => ({
  type: 'text', text: `สลิปนี้${ai?.datetime ? 'เก่ากว่า ' + (who.couple.stale_slip_hours ?? STALE_SLIP_HOURS) + ' ชม.' : 'ไม่มีวันที่'} (${formatBaht(amount)}) นับเป็นรายการวันนี้ไหม?`,
  quickReply: { items: [btn('นับเป็นรายการวันนี้', `fix:${id}:today`), btn('ไม่นับ', `fix:${id}:ignore`)] },
})

/** หนี้ที่ทิศการโอนของสลิปตรงกัน · สลิปร้านที่ผู้ให้ยืมจ่าย ลงบัญชียืมได้ */
function targets(ctx: Ctx, who: Who, slip: Slip, c: Classified | null): Targets {
  const debt = ctx.repo.activeDebt(who.couple.id)
  const shop = debt && c?.kind !== 'settlement' && debt.lender === slip.member_id ? { debt, kind: 'borrow' as const } : undefined
  return { from: c?.kind === 'settlement' ? c.from : undefined, l: loanFor(ctx, who.couple.id, c), d: debtFor(ctx, who.couple.id, c) ?? shop }
}

/** ส่งสลิปเดิมซ้ำ: นับอยู่ = บอกว่าบันทึกแล้ว · ยังไม่นับ/ลบไปแล้ว = ถามใหม่ (ใช้สลิปแถวเดิม จึงไม่นับซ้ำ) */
function resent(ctx: Ctx, who: Who, slip: Slip): Message[] {
  const { repo } = ctx
  const text = (t: string): Message[] => [{ type: 'text', text: t }]
  if (slip.couple_id !== who.couple.id || repo.recordOfSlip(slip.id) || repo.loanPaymentOfSlip(slip.id) || repo.debtEntryOfSlip(slip.id)) return text(dupText(slip.created_at))
  if (slip.status === 'await_amount') return text(slip.member_id === who.member.id ? ASK_AMOUNT : `สลิปนี้รอ${repo.member(slip.member_id)!.display_name}พิมพ์ยอด`)
  const amount = slip.amount_satang
  if (!amount) return text(dupText(slip.created_at)) // ใบแรกยังอ่านไม่เสร็จ หรือครบโควตาอ่านรูป
  const ai = aiOf(slip)
  if (slip.status === 'pending') return [slip.rule === 'stale' ? staleAsk(who, slip.id, ai, amount) : amountAsk(slip.id, amount)]
  repo.updateSlip(slip.id, { ignored: 1 }) // ลบออกจากรายการ/ลบรายการไปแล้ว → กลับมาอยู่ใน "สลิปที่ไม่นับ"
  const c = ai ? classify({ ...ai, amount: amount / 100 }, repo.member(slip.member_id)!, who.members) : null
  return [choiceCard(ctx, who, slip, `สลิป ${formatBaht(amount)} เคยส่งแล้ว แต่ยังไม่นับ นับเป็นอะไร?`, [], targets(ctx, who, slip, c), [pb('หารกัน (ค่าใช้จ่าย)', `fix:${slip.id}:count`), pb('ไม่นับ', `fix:${slip.id}:ignore`)])]
}

const aiOf = (slip: Slip): SlipAi | null => (slip.ai_json ? JSON.parse(slip.ai_json) : null)

/** การ์ดรายการจากสลิป + ปุ่มแก้แตะเดียว (เปลี่ยนการหาร · ไม่นับ · เป็นเคลียร์ยอด) + เตือนตั้งค่าวันละครั้ง */
function slipExpenseReply(ctx: Ctx, who: Who, e: Expense, rule: string | null, title?: string): Message[] {
  const members = ctx.repo.members(who.couple.id)
  const card = expenseCard(e, members, ctx.repo.ledger(who.couple.id, e.day).net, title, appUrl(ctx.cfg.liffId, `/e/${e.id}`))
  const qr = card.quickReply as { items: unknown[] }
  if (ctx.repo.activeDebt(who.couple.id)?.lender === e.paid_by) qr.items.push(btn(DEBT_LABEL.borrow, `fix:${e.slip_id}:debt`))
  qr.items.push(btn('ไม่นับ', `fix:${e.slip_id}:ignore`))
  if (rule === 'person') qr.items.push(btn('เป็นเคลียร์ยอด', `fix:${e.slip_id}:settle`))
  return [card, ...nudge(ctx, who.couple, members, e.day)]
}

/** ปุ่มแก้บนการ์ดเคลียร์ยอด ตามหนี้ที่ active และทิศการโอน · ว่าง = ไม่มีหนี้ ใช้ข้อความเดิม */
function settleFixes(ctx: Ctx, coupleId: number, c: Classified | null): SettleFix[] {
  const d = debtFor(ctx, coupleId, c)
  return [...(loanFor(ctx, coupleId, c) ? ['loan' as const] : []), ...(reverseLoan(ctx, coupleId, c) ? ['reverse' as const] : []), ...(d ? [d.kind] : [])]
}

function settlementReply(ctx: Ctx, who: Who, slipId: number, text: string): Message[] {
  return [{ type: 'text', text, quickReply: { items: [btn('ไม่ใช่เคลียร์ยอด', `fix:${slipId}:notsettle`)] } }]
}

function createSlipExpense(ctx: Ctx, who: Who, slip: Slip, paidBy: number, amount: number, merchant: string, category: string | null, mode: SplitMode, actor: number, was?: Expense) {
  const now = new Date(ctx.now()).toISOString()
  const e = ctx.repo.createExpense({
    coupleId: who.couple.id, paidBy, amount, merchant: merchant.slice(0, 60), category, occurredAt: now, day: ctx.repo.dayOf(who.couple, ctx.now()),
    mode, ratio: was?.ratio, treatedBy: was?.treated_by, source: 'slip', slipId: slip.id, createdBy: actor, createdAt: now,
  })
  ctx.repo.updateSlip(slip.id, { kind: 'expense' })
  return e
}

/** ยืนยันยอดแล้ว → บันทึกตามกฎ (ไม่ตรวจสลิปเก่าซ้ำ) · คืนข้อความที่จะ reply */
export function finalizeSlip(ctx: Ctx, who: Who, slip: Slip, amount: number): Message[] {
  const { repo } = ctx
  const poster = repo.member(slip.member_id)!
  const ai = aiOf(slip)
  repo.updateSlip(slip.id, { status: 'done', amount_satang: amount })
  const c = ai ? classify({ ...ai, amount: amount / 100 }, poster, who.members) : null
  if (c?.kind === 'settlement') {
    const loan = loanFor(ctx, who.couple.id, c)
    const debt = debtFor(ctx, who.couple.id, c)
    if (loan) return loanSlipReply(ctx, who, repo.slip(slip.id)!, loan, c, amount, ai, poster.id, debt)
    const fixes = settleFixes(ctx, who.couple.id, c)
    if (debt) return debtSlipReply(ctx, who, repo.slip(slip.id)!, debt, c, amount, ai, poster.id, fixes)
    const text = recordSettlement(ctx, who.couple, c.from, c.to, amount, slip.id, poster.id)
    return fixes.length ? [settleCard(text, slip.id, fixes, repo.activeLoan(who.couple.id))] : settlementReply(ctx, who, slip.id, text)
  }
  if (c?.kind === 'self') {
    repo.updateSlip(slip.id, { ignored: 1, kind: 'unknown' })
    return [{
      type: 'text', text: `${SELF_MERCHANT} ${formatBaht(amount)} — ไม่นับเข้ายอด`,
      quickReply: { items: [btn('นับเป็นค่าใช้จ่าย', `fix:${slip.id}:count`)] },
    }]
  }
  const x = c?.kind === 'expense' ? c : { merchant: ai?.merchant || 'สลิป', category: ai?.category ?? null, rule: 'shop' }
  const e = createSlipExpense(ctx, who, slip, poster.id, amount, x.merchant, x.category, who.couple.default_split, poster.id)
  const [card, ...rest] = slipExpenseReply(ctx, who, e, x.rule)
  return [card, ...dupNote(ctx, who.couple, e), ...rest]
}

export type FixOp = 'today' | 'ignore' | 'count' | 'notsettle' | 'settle' | 'half' | 'mine' | 'theirs' | 'loan' | 'unloan' | 'split' | 'debt' | 'change'

/**
 * แก้สลิปแตะเดียว (ปุ่มในแชท และ "นับ" จากแอป) · สลิปมี expense หรือ settlement อย่างมากหนึ่งอย่าง
 * + ค่าผ่อน (loan_payments) ได้อีกหนึ่ง (B23: ค่างวด + ยอดหารกันจากสลิปเดียว) · หรือเป็นรายการในบัญชียืมอย่างเดียว (B26)
 * คืนข้อความที่จะ reply
 */
export function fixSlip(ctx: Ctx, who: Who, slip: Slip, op: FixOp, actor: number): Message[] {
  const { repo } = ctx
  const day = ctx.repo.dayOf(who.couple, ctx.now())
  const members = repo.members(who.couple.id)
  const poster = repo.member(slip.member_id)!
  const text = (t: string, items: unknown[] = []) => [{ type: 'text', text: t, ...(items.length ? { quickReply: { items } } : {}) }]
  const net = () => netText(repo.ledger(who.couple.id, day).net, members)
  const stalePending = slip.status === 'pending' && slip.rule === 'stale'
  const rec = repo.recordOfSlip(slip.id)
  const amount = slip.amount_satang ?? 0
  const ai = aiOf(slip)
  const c = ai && amount ? classify({ ...ai, amount: amount / 100 }, poster, members) : null
  log.info('slip_fix', { slip: slip.id, op, member: actor })
  const lp = repo.loanPaymentOfSlip(slip.id)
  const at = new Date(ctx.now()).toISOString()
  const de = repo.debtEntryOfSlip(slip.id)
  if (de && repo.debt(de.debt_id)!.status !== 'active') return text('สลิปนี้อยู่ในบัญชียืมที่ปิดไปแล้ว')
  /** ถอดจากหนี้ทุกชนิด (ค่าผ่อน / บัญชียืม) */
  const dropLoan = () => {
    if (lp) repo.deleteLoanPayment(lp.id, actor, at)
    if (de) repo.deleteDebtEntry(de.id, actor, at)
  }
  const dropRec = () => {
    if (rec?.entity === 'expense') repo.deleteExpense(rec.row.id, actor, day)
    else if (rec?.entity === 'settlement') repo.deleteSettlement(rec.row.id, actor, day)
  }
  const unask = () => slip.rule === LOAN_ASK && repo.updateSlip(slip.id, { rule: 'partner' })

  if (op === 'today') {
    if (!stalePending) return text('สลิปนี้ตอบไปแล้ว')
    const hours = who.couple.pending_answer_hours ?? PENDING_ANSWER_HOURS
    if (ctx.now() - Date.parse(slip.created_at) > hours * 3600_000) {
      repo.updateSlip(slip.id, { status: 'done', ignored: 1 })
      return text(`เกิน ${hours} ชม. แล้ว สลิปนี้ไม่นับ · กดนับทีหลังได้จากแอป`)
    }
    if (!c || c.kind === 'ignore' || c.kind === 'ask_amount' || c.kind === 'stale') {
      repo.updateSlip(slip.id, { status: 'await_amount', kind: 'expense', rule: null })
      return text(ASK_AMOUNT)
    }
    return afterClassify(ctx, who, repo.updateSlip(slip.id, { rule: c.rule }), c)
  }
  if (stalePending && op !== 'ignore') return text('ตอบก่อนว่าจะนับสลิปนี้ไหม')

  if (op === 'change') {
    const now = de ? 'debt' : lp ? 'loan' : rec ? (rec.entity === 'settlement' ? 'settle' : 'count') : undefined
    const label = { debt: de && DEBT_LABEL[de.kind as 'repay' | 'borrow'], loan: lp && `ผ่อน "${repo.loan(lp.loan_id)!.title}"`, settle: 'เคลียร์ยอดหารกัน', count: 'ค่าใช้จ่ายหารกัน' }
    return [choiceCard(ctx, who, slip, `${formatBaht(de?.amount_satang ?? (rec?.entity === 'expense' ? rec.row.amount_satang : amount))} ตอนนี้${now ? `นับเป็น ${label[now]}` : 'ยังไม่นับ'}`, ['ถูกแล้วไม่ต้องกดอะไร · ยอดไม่เปลี่ยนจนกว่าจะเลือกใหม่'], targets(ctx, who, slip, c),
      [...(now === 'count' ? [] : [pb('หารกัน (ค่าใช้จ่าย)', `fix:${slip.id}:count`)]), pb('ไม่นับสลิปนี้', `fix:${slip.id}:ignore`)], now)]
  }
  if (op === 'debt') {
    const d = repo.activeDebt(who.couple.id)
    if (!d) return text('ยังไม่ได้เปิดบัญชียืมสะสม')
    if (de) return text('สลิปนี้อยู่ในบัญชียืมแล้ว')
    const value = rec?.entity === 'expense' ? rec.row.amount_satang : amount // รายการร้านที่แก้ยอดแล้วใช้ยอดที่แก้
    if (!value) return text('สลิปนี้ไม่มียอด')
    const between = debtFor(ctx, who.couple.id, c)
    if (!between && (rec?.entity === 'expense' ? rec.row.paid_by : poster.id) !== d.lender) return text('ลงบัญชียืมได้เฉพาะสลิปที่ผู้ให้ยืมเป็นคนจ่าย')
    const shop = between ? null : rec?.entity === 'expense' ? rec.row.merchant : c?.kind === 'expense' ? c.merchant : 'สลิป'
    dropRec()
    dropLoan()
    unask()
    repo.updateSlip(slip.id, { status: 'done', ignored: 0 })
    return [recordDebtSlip(ctx, who, slip, between ?? { debt: d, kind: 'borrow' }, value, ai, actor, shop)]
  }
  if (op === 'loan') {
    const l = repo.activeLoan(who.couple.id)
    if (!l) return text('ไม่มีรายการผ่อนที่ใช้อยู่')
    if (reverseLoan(ctx, who.couple.id, c)) return text('สลิปนี้เป็นเงินที่ผู้ให้ยืมโอนให้ ไม่ใช่ค่าผ่อน')
    if (!amount) return text('สลิปนี้ไม่มียอด')
    if (lp && !rec) return text('สลิปนี้เป็นค่าผ่อนอยู่แล้ว')
    dropRec()
    dropLoan()
    unask()
    const pay = addSlipPayment(ctx, l, slip, amount, ai, actor)
    repo.updateSlip(slip.id, { status: 'done', ignored: 0 })
    return [loanPaidCard(ctx, slip.id, pay)]
  }
  if (op === 'unloan' || op === 'split') {
    if (!lp) return text('สลิปนี้ไม่ได้เป็นค่าผ่อน')
    const l = repo.loan(lp.loan_id)!
    dropLoan()
    if (rec?.entity === 'settlement') repo.deleteSettlement(rec.row.id, actor, day)
    if (op === 'split') return [askCard(ctx, who, repo.slip(slip.id)!, amount, { ...targets(ctx, who, slip, c), l })]
    const t = recordSettlement(ctx, who.couple, repo.member(l.borrower)!, repo.member(l.lender)!, amount, slip.id, actor)
    return [settleCard(t, slip.id, settleFixes(ctx, who.couple.id, c), l)]
  }

  if (op === 'ignore') {
    dropRec()
    dropLoan()
    unask()
    repo.updateSlip(slip.id, { status: 'done', ignored: 1 })
    if (!amount) return text(`ไม่นับสลิปนี้แล้ว\nยอดตอนนี้: ${net()}`)
    return [choiceCard(ctx, who, slip, `ไม่นับสลิปนี้แล้ว (${formatBaht(amount)})`, [`ยอดตอนนี้: ${net()}`, 'กดผิดหรือเปลี่ยนใจ เลือกใหม่ได้เลย'], targets(ctx, who, slip, c), [pb('หารกัน (ค่าใช้จ่าย)', `fix:${slip.id}:count`)])]
  }
  if (op === 'notsettle') {
    if (rec?.entity !== 'settlement') return text('สลิปนี้ไม่ได้เป็นเคลียร์ยอดแล้ว')
    const payer = repo.member(rec.row.from_member)!
    const other = members.find((m) => m.id !== payer.id)!
    return text('เป็นอะไรดี?', [btn('หารครึ่ง', `fix:${slip.id}:half`), btn(`ของ${payer.display_name}`, `fix:${slip.id}:mine`), btn(`ของ${other.display_name}`, `fix:${slip.id}:theirs`), btn('ไม่นับ', `fix:${slip.id}:ignore`)])
  }
  if (op === 'settle') {
    if (rec?.entity === 'settlement' && !lp) return text('สลิปนี้เป็นเคลียร์ยอดอยู่แล้ว')
    // สลิปโอนระหว่างคู่ (เช่นข้อ 4 ของหนี้ผ่อน) ใช้ทิศจากสลิป ไม่ใช่คนส่งรูป
    const from = rec?.entity === 'expense' ? repo.member(rec.row.paid_by)! : c?.kind === 'settlement' ? c.from : poster
    dropRec()
    dropLoan()
    unask()
    const to = members.find((m) => m.id !== from.id)!
    const t = recordSettlement(ctx, who.couple, from, to, amount, slip.id, actor)
    const fixes = settleFixes(ctx, who.couple.id, c)
    return fixes.length ? [settleCard(t, slip.id, fixes, repo.activeLoan(who.couple.id))] : settlementReply(ctx, who, slip.id, t)
  }
  // count / half / mine / theirs → เป็นค่าใช้จ่าย
  const mode: SplitMode = op === 'count' ? who.couple.default_split : op
  if (rec?.entity === 'expense') {
    if (op === 'count') return text('สลิปนี้นับอยู่แล้ว')
    const e = rec.row.split_mode === mode && !(mode === 'theirs' && rec.row.treated_by) ? rec.row : repo.updateExpense(rec.row.id, { mode }, actor, day)
    return slipExpenseReply(ctx, who, e, slip.rule, '✓ เปลี่ยนการหารแล้ว')
  }
  // ย้ายกลับจากบัญชียืม → ใช้ค่าที่เคยแก้ไว้ (ยอด คนจ่าย ชื่อ การหาร) ไม่อ่านจากสลิปใหม่
  const was = de && repo.movedExpense(slip.id)
  let paidBy = was?.paid_by ?? poster.id
  if (rec?.entity === 'settlement') {
    paidBy = rec.row.from_member
    repo.deleteSettlement(rec.row.id, actor, day)
  } else if (!was && c?.kind === 'settlement') paidBy = c.from.id
  // สลิปที่ระบบเคยจัดเป็นเติมเงิน แล้วคนกดนับ → ไม่ใช้ป้าย "เติมเงิน/โอนเข้าบัญชีตัวเอง" เป็นชื่อรายการ
  const merchant = was ? was.merchant : c?.kind === 'expense' ? c.merchant : c?.kind === 'settlement' ? PERSON_MERCHANT : ai?.merchant || 'สลิป'
  const category = was ? was.category : c?.kind === 'expense' ? c.category : null
  dropLoan()
  unask()
  repo.updateSlip(slip.id, { status: 'done', ignored: 0 })
  const e = createSlipExpense(ctx, who, slip, paidBy, was?.amount_satang ?? amount, merchant, category, op === 'count' && was ? was.split_mode : mode, actor, op === 'count' ? was : undefined)
  return slipExpenseReply(ctx, who, e, c && 'rule' in c ? c.rule : slip.rule, '✓ นับเป็นค่าใช้จ่ายแล้ว')
}

/** postback slip:<id>:ok|edit และ fix:<id>:<op> · คืน true ถ้าจัดการแล้ว */
export async function onSlipPostback(ctx: Ctx, ev: LineEvent, who: Who, data: string) {
  const f = data.match(/^fix:(\d+):(today|ignore|count|notsettle|settle|half|mine|theirs|loan|unloan|split|debt|change)$/)
  if (f) {
    const slip = ctx.repo.slip(Number(f[1]))
    if (!slip || slip.couple_id !== who.couple.id) return true
    await reply(ctx, ev, fixSlip(ctx, who, slip, f[2] as FixOp, who.member.id))
    return true
  }
  const m = data.match(/^slip:(\d+):(ok|edit)$/)
  if (!m) return false
  const slip = ctx.repo.slip(Number(m[1]))
  if (!slip || slip.couple_id !== who.couple.id) return true
  if (slip.status === 'done') return void (await replyText(ctx, ev, 'สลิปนี้บันทึกไปแล้ว')), true
  if (m[2] === 'ok' && slip.amount_satang) await reply(ctx, ev, finalizeSlip(ctx, who, slip, slip.amount_satang))
  else {
    ctx.repo.updateSlip(slip.id, { status: 'await_amount' })
    await replyText(ctx, ev, 'พิมพ์ยอดที่ถูกได้เลย เช่น 85')
  }
  return true
}

/** ข้อความตัวเลขล้วนหลังบอทขอยอด → ใช้เป็นยอดของสลิปที่รออยู่ · คืน true ถ้าจัดการแล้ว */
export async function onAwaitingAmount(ctx: Ctx, ev: LineEvent, who: Who, amount: number | null) {
  if (amount === null) return false
  const slip = ctx.repo.awaitingSlip(who.couple.id, who.member.id)
  if (!slip) return false
  await reply(ctx, ev, finalizeSlip(ctx, who, slip, amount))
  return true
}
