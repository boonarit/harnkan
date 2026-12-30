// B26: สลิป → บัญชียืมสะสม · บันทึกก่อน แก้ทีหลัง (ปุ่มแก้บน Flex card)
import type { Ctx } from '../app.ts'
import type { Couple, Debt, Member, Slip } from '../db/repo.ts'
import { entryCard } from '../debt.ts'
import { debtBalance } from '../domain/debt.js'
import type { Message } from '../line/client.ts'
import { recordSettlement } from '../settle.ts'
import type { Classified } from './classify.ts'
import { askCard, owedSplit, pb, settleCard, slipPaidAt } from './loanslip.ts'
import type { SettleFix } from './loanslip.ts'
import type { SlipAi } from './vision.ts'

type Who = { couple: Couple; member: Member; members: Member[] }

/** สลิประหว่างคู่ ↔ บัญชี active: ผู้ยืม→ผู้ให้ยืม = repay · ผู้ให้ยืม→ผู้ยืม = borrow */
export function debtFor(ctx: Ctx, coupleId: number, c: Classified | null): { debt: Debt; kind: 'repay' | 'borrow' } | undefined {
  if (c?.kind !== 'settlement') return undefined
  const debt = ctx.repo.activeDebt(coupleId)
  return debt && { debt, kind: c.from.id === debt.borrower ? 'repay' : 'borrow' }
}

/** ลงบัญชีจากสลิป + การ์ดพร้อมปุ่มแก้ · shop = สลิปร้านที่ผู้ให้ยืมจ่าย */
export function recordDebtSlip(ctx: Ctx, who: Who, slip: Slip, d: { debt: Debt; kind: 'repay' | 'borrow' }, amount: number, ai: SlipAi | null, actor: number, shop: string | null = null): Message {
  const e = ctx.repo.addDebtEntry({ debtId: d.debt.id, kind: d.kind, amount, note: shop, occurredAt: slipPaidAt(ctx, ai), slipId: slip.id, createdBy: actor, createdAt: new Date(ctx.now()).toISOString() })
  return entryCard(ctx, who.members, e, [shop === null ? pb('ไม่ใช่ เป็นเคลียร์ยอด', `fix:${slip.id}:settle`) : pb('ไม่ใช่ หารตามปกติ', `fix:${slip.id}:count`), pb('ไม่นับ', `fix:${slip.id}:ignore`)])
}

/** ตรงยอดหารกัน = เคลียร์ยอด · คืนเกินยอดคงเหลือ = ถาม · นอกนั้นลงบัญชียืมทันที */
export function debtSlipReply(ctx: Ctx, who: Who, slip: Slip, d: { debt: Debt; kind: 'repay' | 'borrow' }, c: Extract<Classified, { kind: 'settlement' }>, amount: number, ai: SlipAi | null, actor: number, fixes: SettleFix[]): Message[] {
  if (amount === owedSplit(ctx, who.couple, c.from)) return [settleCard(recordSettlement(ctx, who.couple, c.from, c.to, amount, slip.id, actor), slip.id, fixes)]
  if (d.kind === 'repay' && amount > debtBalance(ctx.repo.debtEntries(d.debt.id))) return [askCard(ctx, who, slip, amount, { from: c.from, d })]
  return [recordDebtSlip(ctx, who, slip, d, amount, ai, actor)]
}
