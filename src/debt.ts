// บัญชียืมสะสม (B25–B26): เปิด/ยืนยัน/ปิด · ยืมเพิ่ม/คืน · การ์ดในกลุ่ม · คำสั่ง "ยืม"
import type { Ctx } from './app.ts'
import type { Couple, Debt, DebtEntry, Member } from './db/repo.ts'
import { debtBalance, debtJson, itemLabel, payable, paysFor } from './domain/debt.js'
import { loanVisible } from './domain/loan.js'
import { clip } from './domain/name.js'
import { addDays } from './domain/time.js'
import type { Message } from './line/client.ts'
import { appUrl } from './line/flex.ts'
import type { LineEvent } from './line/router.ts'
import { bahtShort, loanToday, tellGroup } from './loan.ts'
import { fixCard } from './slip/loanslip.ts'

type Who = { couple: Couple; member: Member; members: Member[] }
export type DebtResult = { ok: true; debt: Debt; text: string } | { ok: false; status: number; text: string }
const fail = (status: number, text: string): DebtResult => ({ ok: false, status, text })
const NOT_FOUND = 'ไม่พบบัญชียืม'
const NOT_ACTIVE = 'บัญชียืมนี้ยังไม่เริ่มหรือปิดไปแล้ว'
const HAS_ACTIVE = 'มีบัญชียืมที่ใช้อยู่แล้ว (มีได้ทีละ 1 บัญชี)'

const nowIso = (ctx: Ctx) => new Date(ctx.now()).toISOString()
export const nameOf = (members: Member[], id: number | null) => members.find((m) => m.id === id)?.display_name ?? '?'
const other = (members: Member[], id: number | null) => members.find((m) => m.id !== id)!
export const debtView = (ctx: Ctx, d: Debt) => debtJson(d, ctx.repo.debtEntries(d.id), loanToday(ctx))
/** รายการที่แอปแสดง: ไม่รวมที่ยกเลิก และ draft หมดอายุ (กติกาเดียวกับหนี้ผ่อน) */
export const visibleDebts = (ctx: Ctx, coupleId: number) => ctx.repo.debtsOf(coupleId).filter((d) => d.status !== 'cancelled' && loanVisible(d, ctx.now()))

export const balanceText = (b: number) => (b < 0 ? `คืนเกิน ${bahtShort(-b)}` : `คงเหลือ ${bahtShort(b)}`)
const balanceNow = (ctx: Ctx, debtId: number) => balanceText(debtBalance(ctx.repo.debtEntries(debtId)))
const KIND = { opening: 'ยอดยกมา', borrow: 'ยืมเพิ่ม', repay: 'คืนเงิน' }
const entryText = (e: DebtEntry) => `${KIND[e.kind]} ${bahtShort(e.amount_satang)}${e.note ? ` · ${e.note}` : ''}`

const pb = (label: string, data: string, style = 'secondary') => ({ type: 'button', style, height: 'sm', action: { type: 'postback', label, data, displayText: label } })
export const debtLink = (ctx: Ctx, id: number, label = 'ดูบัญชียืม') => {
  const uri = appUrl(ctx.cfg.liffId, `/debts/${id}`)
  return uri ? [{ type: 'button', style: 'link', height: 'sm', action: { type: 'uri', label, uri } }] : []
}

/** การ์ดหลังลงรายการ · buttons = ปุ่มแก้ (ไม่ใส่ = "ไม่ใช่ ลบรายการนี้") */
export function entryCard(ctx: Ctx, members: Member[], e: DebtEntry, buttons: unknown[] = [pb('ไม่ใช่ ลบรายการนี้', `debt:del:${e.id}`)]): Message {
  const d = ctx.repo.debt(e.debt_id)!
  const rows = ctx.repo.debtEntries(d.id)
  const item = paysFor(rows, e)
  const same = e.kind === 'repay' && !item ? payable(rows, e.amount_satang, e.id) : []
  if (item) {
    return fixCard(`✓ คืน "${itemLabel(item)}" แล้ว (บัญชียืมสะสม)`, [`${bahtShort(e.amount_satang)} ตรงกับรายการที่ยืม`, `${nameOf(members, d.lender)} ให้ ${nameOf(members, d.borrower)} ยืม · ${balanceNow(ctx, d.id)}`],
      [pb('ไม่ใช่ คืนเป็นก้อน', `debt:lump:${e.id}`), ...buttons, ...debtLink(ctx, d.id)])
  }
  if (same.length > 1) {
    // shortcut: ในแชทเลือกได้ 3 รายการล่าสุด ที่เหลือเลือกในแอป
    return fixCard('✓ คืนบัญชียืมสะสมแล้ว', [entryText(e), balanceNow(ctx, d.id), 'มีหลายรายการยอดเท่านี้ คืนรายการไหน? (ไม่เลือก = คืนเป็นก้อน)'],
      [...same.slice(-3).map((x) => pb(clip(`คืน ${itemLabel(x)}`, 20), `debt:pair:${e.id}:${x.id}`)), ...buttons, ...debtLink(ctx, d.id)])
  }
  return fixCard(e.kind === 'repay' ? '✓ คืนบัญชียืมสะสมแล้ว' : '✓ ลงบัญชียืมสะสมแล้ว', [entryText(e), `${nameOf(members, d.lender)} ให้ ${nameOf(members, d.borrower)} ยืม · ${balanceNow(ctx, d.id)}`], [...buttons, ...debtLink(ctx, d.id)])
}

const notify = (ctx: Ctx, who: Who, text: string) => tellGroup(ctx, who.couple, [{ type: 'text', text }])

/** สร้าง draft ในแอป + push การ์ดให้อีกฝ่ายยืนยันยอดยกมา */
export async function createDebt(ctx: Ctx, who: Who, n: { lender: number; opening: number; remindDay: number; target: number | null }): Promise<DebtResult> {
  const { repo } = ctx
  if (repo.activeDebt(who.couple.id)) return fail(409, HAS_ACTIVE)
  const at = nowIso(ctx)
  const d = repo.tx(() => {
    const x = repo.createDebt({ coupleId: who.couple.id, lender: n.lender, borrower: other(who.members, n.lender).id, remindDay: n.remindDay, target: n.target, createdBy: who.member.id, createdAt: at })
    if (n.opening > 0) repo.addDebtEntry({ debtId: x.id, kind: 'opening', amount: n.opening, occurredAt: at, createdBy: who.member.id, createdAt: at })
    return x
  })
  const failed = await tellGroup(ctx, who.couple, [fixCard('เปิดบัญชียืมสะสม', [
    `${nameOf(who.members, d.lender)} ให้ ${nameOf(who.members, d.borrower)} ยืม`, `ยอดยกมา ${bahtShort(n.opening)}`,
    `สรุปทุกวันที่ ${d.remind_day}${d.target_satang ? ` · เป้าคืนเดือนละ ${bahtShort(d.target_satang)}` : ''}`,
    `รอ${other(who.members, d.created_by).display_name}กดยืนยันก่อนเริ่มใช้`,
  ], [pb('ยืนยัน', `debt:ok:${d.id}`, 'primary'), pb('ไม่ถูกต้อง', `debt:no:${d.id}`), ...debtLink(ctx, d.id)])])
  return { ok: true, debt: d, text: `สร้างแล้ว รออีกฝ่ายกดยืนยัน${failed ? `ในแอป${failed}` : 'ในกลุ่ม'}` }
}

function own(ctx: Ctx, who: Who, id: number) {
  const d = ctx.repo.debt(id)
  return d && d.couple_id === who.couple.id ? d : undefined
}

/** ยืนยัน/ปฏิเสธ draft · คนยืนยัน = อีกฝ่ายของคนสร้าง · กดซ้ำได้ผลเดิม */
export function answerDebt(ctx: Ctx, who: Who, id: number, yes: boolean): DebtResult {
  const d = own(ctx, who, id)
  if (!d) return fail(404, NOT_FOUND)
  if (d.status === 'active' || d.status === 'closed') return yes ? { ok: true, debt: d, text: 'ยืนยันไปแล้ว ✓' } : fail(409, 'บัญชีนี้ยืนยันไปแล้ว')
  if (d.status === 'cancelled') return yes ? fail(409, 'บัญชีนี้ถูกยกเลิกไปแล้ว') : { ok: true, debt: d, text: 'ยกเลิกไปแล้ว' }
  if (!loanVisible(d, ctx.now())) return fail(409, 'บัญชีนี้หมดเวลายืนยันแล้ว (7 วัน) สร้างใหม่ในแอปได้')
  if (who.member.id === d.created_by) return fail(403, `รอ${other(who.members, d.created_by).display_name}กดยืนยัน (คนสร้างยืนยันเองไม่ได้)`)
  if (!yes) return { ok: true, debt: ctx.repo.updateDebt(d.id, { status: 'cancelled', cancelled_at: nowIso(ctx) }, who.member.id, 'reject'), text: 'โอเค ไม่เปิดบัญชีนี้ · สร้างใหม่ให้ถูกได้ในแอป' }
  if (ctx.repo.activeDebt(who.couple.id)) return fail(409, HAS_ACTIVE)
  const after = ctx.repo.updateDebt(d.id, { status: 'active', confirmed_at: nowIso(ctx), last_remind: loanToday(ctx) }, who.member.id, 'confirm')
  return { ok: true, debt: after, text: `✓ เริ่มบัญชียืมสะสมแล้ว · ${balanceNow(ctx, d.id)}\nจดยอดยืม: พิมพ์ "ยืม 500 ค่ายา" · คืนเงิน: ส่งสลิปในกลุ่มนี้` }
}

/** cancel = คนสร้างถอน draft · close = ปิดบัญชี (ยังมียอดค้าง = ยกหนี้ เฉพาะผู้ให้ยืม) */
export async function endDebt(ctx: Ctx, who: Who, id: number, how: 'cancel' | 'close'): Promise<DebtResult> {
  const d = own(ctx, who, id)
  if (!d) return fail(404, NOT_FOUND)
  if (how === 'cancel') {
    if (d.status !== 'draft') return fail(409, 'ยกเลิกได้เฉพาะบัญชีที่ยังไม่ยืนยัน')
    return { ok: true, debt: ctx.repo.updateDebt(d.id, { status: 'cancelled', cancelled_at: nowIso(ctx) }, who.member.id, 'cancel'), text: 'ยกเลิกแล้ว' }
  }
  if (d.status !== 'active') return fail(409, NOT_ACTIVE)
  const left = debtBalance(ctx.repo.debtEntries(d.id))
  if (left !== 0 && who.member.id !== d.lender) return fail(403, 'ยังมียอดคงเหลือ ผู้ให้ยืมเท่านั้นที่ปิดบัญชีได้')
  const after = ctx.repo.updateDebt(d.id, { status: 'closed', closed_at: nowIso(ctx) }, who.member.id, 'close')
  const failed = await notify(ctx, who, `${who.member.display_name}ปิดบัญชียืมสะสมแล้ว · ${balanceText(left)}${left > 0 ? ' (ยกหนี้)' : ''}`)
  return { ok: true, debt: after, text: `ปิดบัญชีแล้ว${failed}` }
}

/** ตั้งวันสรุป / เป้า / เปิด-ปิดการ์ด · ทั้งสองฝ่ายตั้งได้ แจ้งกลุ่มทุกครั้ง */
export async function setDebt(ctx: Ctx, who: Who, id: number, p: { remind?: boolean; remindDay?: number; target?: number | null }): Promise<DebtResult> {
  const d = own(ctx, who, id)
  if (!d) return fail(404, NOT_FOUND)
  if (d.status !== 'active') return fail(409, NOT_ACTIVE)
  const patch: Parameters<Ctx['repo']['updateDebt']>[1] = {}
  if (p.remind !== undefined) patch.remind = p.remind ? 1 : 0
  if (p.target !== undefined) patch.target_satang = p.target
  if (p.remindDay !== undefined) patch.remind_day = p.remindDay
  if ((p.remindDay !== undefined && p.remindDay !== d.remind_day) || (p.remind && !d.remind)) {
    // เปลี่ยนวันหรือเปิดการ์ดใหม่แล้วไม่ส่งรอบที่ผ่านไปแล้วย้อนหลัง · วันใหม่ = วันนี้ ยังส่งวันนี้
    const y = addDays(loanToday(ctx), -1)
    patch.last_remind = (d.last_remind ?? '') > y ? d.last_remind : y
  }
  if (!Object.keys(patch).length) return fail(400, 'ไม่มีอะไรให้ตั้งค่า')
  const after = ctx.repo.updateDebt(d.id, patch, who.member.id, 'settings')
  const failed = await notify(ctx, who, `${who.member.display_name}ตั้งค่าบัญชียืม: ${after.remind ? `สรุปทุกวันที่ ${after.remind_day}` : 'ปิดการ์ดสรุปรายเดือน'} · ${after.target_satang ? `เป้าคืนเดือนละ ${bahtShort(after.target_satang)}` : 'ไม่ตั้งเป้า'}`)
  return { ok: true, debt: after, text: `บันทึกแล้ว${failed}` }
}

/** ลงรายการจากแอป (แจ้งกลุ่ม) · คืนที่ผู้ยืมบันทึกเอง = รอผู้ให้ยืมยืนยัน */
export async function addEntry(ctx: Ctx, who: Who, id: number, n: { kind: 'borrow' | 'repay'; amount: number; note: string | null; occurredAt: string }): Promise<DebtResult> {
  const d = own(ctx, who, id)
  if (!d) return fail(404, NOT_FOUND)
  if (d.status !== 'active') return fail(409, NOT_ACTIVE)
  const rows = ctx.repo.debtEntries(d.id)
  const waiting = rows.reduce((s, e) => s + (e.status === 'pending' ? e.amount_satang : 0), 0) // คืนที่รอยืนยัน กินยอดไว้แล้ว
  if (n.kind === 'repay' && n.amount > debtBalance(rows) - waiting) return fail(409, `ยอดคืนมากกว่ายอดคงเหลือ${waiting ? ` (มีที่รอยืนยันอยู่ ${bahtShort(waiting)})` : ''}`)
  const wait = n.kind === 'repay' && who.member.id !== d.lender
  const e = ctx.repo.addDebtEntry({ debtId: d.id, ...n, status: wait ? 'pending' : 'active', createdBy: who.member.id, createdAt: nowIso(ctx) })
  const msg = wait
    ? fixCard('คืนเงินยืม (ไม่มีสลิป)', [entryText(e), ...(e.pays_id ? [`ตรงกับ "${itemLabel(ctx.repo.debtEntry(e.pays_id)!)}"`] : []), `รอ${nameOf(who.members, d.lender)}ยืนยันว่าได้รับแล้ว`], [pb('ได้รับแล้ว', `debt:pay:${e.id}`, 'primary'), pb('ไม่ใช่ ลบรายการนี้', `debt:del:${e.id}`), ...debtLink(ctx, d.id)], '#B5651D')
    : entryCard(ctx, who.members, e)
  const failed = await tellGroup(ctx, who.couple, [msg])
  return { ok: true, debt: d, text: `${wait ? 'บันทึกแล้ว รอผู้ให้ยืมยืนยัน' : 'บันทึกแล้ว'}${failed}` }
}

/** ยืนยันรับเงินคืน (ผู้ให้ยืม) หรือลบรายการ (ทั้งสองฝ่าย · ยังเห็นแบบขีดฆ่า) */
export function changeEntry(ctx: Ctx, who: Who, entryId: number, how: 'pay' | 'del'): DebtResult {
  const { repo } = ctx
  const e = repo.debtEntry(entryId)
  const d = e && own(ctx, who, e.debt_id)
  if (!e || !d) return fail(404, 'ไม่พบรายการ')
  if (d.status !== 'active') return fail(409, NOT_ACTIVE)
  if (e.kind === 'opening') return fail(409, 'ยอดยกมายืนยันแล้ว ลบไม่ได้ · ลงรายการยืมหรือคืนเพื่อปรับยอดแทน')
  if (e.status === 'deleted') return how === 'del' ? { ok: true, debt: d, text: 'ลบไปแล้ว' } : fail(409, 'รายการนี้ถูกลบไปแล้ว')
  if (how === 'pay') {
    if (who.member.id !== d.lender) return fail(403, 'ผู้ให้ยืมเท่านั้นที่ยืนยันได้')
    if (e.kind !== 'repay') return fail(409, 'รายการนี้ไม่ใช่การคืนเงิน')
    if (e.status === 'pending' && e.amount_satang > debtBalance(repo.debtEntries(d.id))) return fail(409, `ยอดนี้มากกว่ายอดคงเหลือแล้ว (${balanceNow(ctx, d.id)}) อาจลงซ้ำกับสลิป · ถ้าซ้ำให้ลบรายการนี้`)
    if (e.status === 'pending') repo.confirmDebtEntry(e.id, who.member.id)
    return { ok: true, debt: d, text: `✓ รับคืน ${bahtShort(e.amount_satang)} แล้ว · ${balanceNow(ctx, d.id)}` }
  }
  repo.deleteDebtEntry(e.id, who.member.id, nowIso(ctx))
  return { ok: true, debt: d, text: `${who.member.display_name}ลบ "${entryText(e)}" ออกจากบัญชียืมแล้ว · ${balanceNow(ctx, d.id)}` }
}

/** คืนรายการไหน (paysId) หรือคืนเป็นก้อน (null) · ทั้งสองฝ่ายแก้ได้ ยอดรวมไม่เปลี่ยน */
export function pairEntry(ctx: Ctx, who: Who, entryId: number, paysId: number | null): DebtResult {
  const e = ctx.repo.debtEntry(entryId)
  const d = e && own(ctx, who, e.debt_id)
  if (!e || !d || e.kind !== 'repay' || e.status === 'deleted') return fail(404, 'ไม่พบรายการคืนเงิน')
  if (d.status !== 'active') return fail(409, NOT_ACTIVE)
  const item = paysId === null ? undefined : payable(ctx.repo.debtEntries(d.id), e.amount_satang, e.id).find((x) => x.id === paysId)
  if (paysId !== null && !item) return fail(409, 'รายการนี้ถูกคืนหรือลบไปแล้ว')
  if (e.pays_id !== paysId) ctx.repo.setDebtPays(e.id, paysId, who.member.id)
  return { ok: true, debt: d, text: `${item ? `✓ คืน "${itemLabel(item)}" แล้ว` : 'แก้เป็นคืนเป็นก้อนแล้ว'} (${bahtShort(e.amount_satang)}) · ${balanceNow(ctx, d.id)}` }
}
export async function pairEntryFromApp(ctx: Ctx, who: Who, entryId: number, paysId: number | null) {
  const before = ctx.repo.debtEntry(entryId)?.pays_id
  const r = pairEntry(ctx, who, entryId, paysId)
  if (r.ok && before !== paysId) await notify(ctx, who, r.text)
  return r
}

/** แบบเดียวกับ changeEntry แต่มาจากแอป → แจ้งกลุ่มด้วย */
export async function changeEntryFromApp(ctx: Ctx, who: Who, entryId: number, how: 'pay' | 'del') {
  const before = ctx.repo.debtEntry(entryId)?.status
  const r = changeEntry(ctx, who, entryId, how)
  if (r.ok && ctx.repo.debtEntry(entryId)!.status !== before) await notify(ctx, who, r.text)
  return r
}

/** ข้อความ "ยืม 500 ค่ายา" → ผู้ยืมในบัญชียืมเพิ่ม ไม่ว่าใครพิมพ์ */
export function borrowMessage(ctx: Ctx, who: Who, amount: number, note: string | null): Message {
  const d = ctx.repo.activeDebt(who.couple.id)
  if (!d) return debtStatusMessage(ctx, who)
  const at = nowIso(ctx)
  return entryCard(ctx, who.members, ctx.repo.addDebtEntry({ debtId: d.id, kind: 'borrow', amount, note, occurredAt: at, createdBy: who.member.id, createdAt: at }))
}

/** คำสั่ง "ยืม": สถานะบัญชี · ยังไม่มี = ลิงก์ไปฟอร์ม */
export function debtStatusMessage(ctx: Ctx, who: Who): Message {
  const d = ctx.repo.activeDebt(who.couple.id) ?? visibleDebts(ctx, who.couple.id).find((x) => x.status === 'draft')
  if (!d) {
    const link = appUrl(ctx.cfg.liffId, '/debts/new')
    return { type: 'text', text: `ยังไม่ได้เปิดบัญชียืมสะสม จึงยังไม่ได้จด · เปิดได้ในแอป${link ? `\n${link}` : ' (ตั้งค่า → เปิดบัญชียืมสะสม)'}` }
  }
  const who2 = `${nameOf(who.members, d.lender)} ให้ ${nameOf(who.members, d.borrower)} ยืม`
  if (d.status === 'draft') {
    return fixCard('บัญชียืมสะสม', [who2, `ยังไม่ได้จด · รอ${other(who.members, d.created_by).display_name}กดยืนยันเปิดบัญชีก่อน`], [pb('ยืนยัน', `debt:ok:${d.id}`, 'primary'), ...debtLink(ctx, d.id)], '#B5651D')
  }
  const v = debtView(ctx, d)
  return {
    type: 'flex', altText: `บัญชียืมสะสม: ${balanceText(v.balance)}`,
    contents: {
      type: 'bubble', size: 'kilo',
      body: { type: 'box', layout: 'vertical', spacing: 'sm', contents: [
        { type: 'text', text: 'บัญชียืมสะสม', weight: 'bold', size: 'sm', color: '#2E7D4F' },
        { type: 'text', text: who2, size: 'sm', wrap: true },
        { type: 'text', text: balanceText(v.balance), weight: 'bold', size: 'lg', wrap: true },
        ...(v.months_left ? [{ type: 'text', text: `เป้าเดือนละ ${bahtShort(v.target)} · อีกประมาณ ${v.months_left} เดือนหมด`, size: 'xs', color: '#6B6459', wrap: true }] : []),
      ] },
      ...(debtLink(ctx, d.id).length ? { footer: { type: 'box', layout: 'vertical', contents: debtLink(ctx, d.id) } } : {}),
    },
  }
}

/** postback debt:ok|no:<debt id> · debt:pay|del|lump:<entry id> · debt:pair:<repay id>:<borrow id> · คืน true ถ้าจัดการแล้ว */
export async function onDebtPostback(ctx: Ctx, ev: LineEvent, who: Who, data: string) {
  const m = data.match(/^debt:(?:(ok|no|pay|del|lump):(\d{1,12})|pair:(\d{1,12}):(\d{1,12}))$/)
  if (!m) return false
  const id = Number(m[2] ?? m[3])
  const r = m[4] || m[1] === 'lump' ? pairEntry(ctx, who, id, m[4] ? Number(m[4]) : null) : m[1] === 'pay' || m[1] === 'del' ? changeEntry(ctx, who, id, m[1]) : answerDebt(ctx, who, id, m[1] === 'ok')
  if (ev.replyToken) await ctx.line.reply(ev.replyToken, [{ type: 'text', text: r.text }])
  return true
}
