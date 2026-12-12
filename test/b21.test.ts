// B21: หนี้ผ่อน — ตารางงวด · ไล่จ่าย · retention · ลบทั้งหมด · active ได้ 1 ต่อคู่
// ตัวอย่างสังเคราะห์: เอ ให้ บี ยืม ฿12,000 ผ่อน 6 × ฿2,100 งวดแรก 5 ม.ค.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { loanState, schedule } from '../src/domain/loan.js'
import { runRetention } from '../src/jobs/retention.ts'
import { wipeCouple } from '../src/wipe.ts'
import { makeCtx } from './helpers/app.ts'
import { seeded } from './helpers/db.ts'

const TERMS = { installment_satang: 210000, count: 6, first_due: '2027-01-05' }
const pay = (amount: number, paid_at: string, id = 0) => ({ amount_satang: amount, paid_at, id })

test('ตารางงวด: วันที่ 31 → วันสุดท้ายของเดือนที่สั้นกว่า · ข้ามปี · ก.พ. ปีอธิกสุรทิน', () => {
  assert.deepEqual(schedule('2026-10-31', 6), ['2026-10-31', '2026-11-30', '2026-12-31', '2027-01-31', '2027-02-28', '2027-03-31'])
  assert.deepEqual(schedule('2027-11-30', 4), ['2027-11-30', '2027-12-30', '2028-01-30', '2028-02-29'])
  assert.deepEqual(schedule('2027-01-05', 6), ['2027-01-05', '2027-02-05', '2027-03-05', '2027-04-05', '2027-05-05', '2027-06-05'])
})

test('ไล่จ่าย: ขาด = partial "ขาดอีก" · เกิน = หักงวดถัดไป · จ่ายช้าแสดงวันจ่ายจริง · สถานะ late/due/upcoming', () => {
  let s = loanState(TERMS, [], '2027-02-10')
  assert.deepEqual(s.items.map((i) => i.status), ['late', 'late', 'due', 'upcoming', 'upcoming', 'upcoming'])
  assert.equal(s.total, 1260000)
  assert.equal(s.remaining, 1260000)

  s = loanState(TERMS, [pay(150000, '2027-01-05T03:00:00Z')], '2027-01-06')
  assert.equal(s.items[0].status, 'partial')
  assert.equal(s.items[0].missing, 60000)
  assert.equal(s.remaining, 1110000)

  // เกิน: 3,000 → งวด 1 ครบ + งวด 2 ได้ 900
  s = loanState(TERMS, [pay(300000, '2027-01-05T03:00:00Z')], '2027-01-06')
  assert.equal(s.items[0].status, 'paid')
  assert.equal(s.items[1].paid, 90000)
  assert.equal(s.items[1].status, 'partial')

  // งวด 3 จ่ายวันที่ 8 มี.ค. (ช้า) → paid + paid_on วันจริง ไม่ติด late
  s = loanState(TERMS, [pay(210000, '2027-01-05T03:00:00Z', 1), pay(210000, '2027-02-05T03:00:00Z', 2), pay(210000, '2027-03-08T03:00:00Z', 3)], '2027-03-20')
  assert.equal(s.items[2].status, 'paid')
  assert.equal(s.items[2].paid_on, '2027-03-08')
  assert.equal(s.paid_count, 3)
  assert.equal(s.next!.n, 4)
  assert.equal(s.next!.status, 'due')
})

test('เกินยอดรวม → complete + overpaid เป็นตัวเลข · remaining 0', () => {
  const s = loanState(TERMS, [pay(1300000, '2027-01-05T03:00:00Z')], '2027-01-06')
  assert.equal(s.complete, true)
  assert.equal(s.remaining, 0)
  assert.equal(s.overpaid, 40000)
  assert.ok(s.items.every((i) => i.status === 'paid'))
  assert.equal(s.next, null)
})

function withLoan() {
  const t = seeded()
  const loan = t.repo.createLoan({ coupleId: t.couple.id, lender: t.a.id, borrower: t.b.id, title: 'ยืมเงิน', principal: 1200000, installment: 210000, count: 6, firstDue: '2027-01-05', createdBy: t.a.id })
  t.repo.updateLoan(loan.id, { status: 'active', confirmed_at: '2027-01-01T00:00:00Z' }, t.b.id, 'confirm')
  return { ...t, loan }
}

test('repo: จ่ายครบ → closed · ลบ payment → กลับมา active · active ซ้อนในคู่เดียวไม่ได้', () => {
  const { repo, couple, a, b, loan } = withLoan()
  const p1 = repo.addLoanPayment({ loanId: loan.id, amount: 630000, paidAt: '2027-01-05T03:00:00Z', source: 'prior', createdBy: a.id })
  assert.equal(repo.loan(loan.id)!.status, 'active')
  const p2 = repo.addLoanPayment({ loanId: loan.id, amount: 630000, paidAt: '2027-04-05T03:00:00Z', source: 'manual', createdBy: a.id, createdAt: '2027-04-05T03:00:00Z' })
  assert.equal(repo.loan(loan.id)!.status, 'closed')
  assert.equal(repo.loan(loan.id)!.closed_at, '2027-04-05T03:00:00Z')
  repo.deleteLoanPayment(p2.id, a.id)
  assert.equal(repo.loan(loan.id)!.status, 'active')
  assert.equal(repo.loan(loan.id)!.closed_at, null)
  assert.equal(repo.loanPayments(loan.id).length, 1)
  assert.equal(repo.loanPayments(loan.id)[0].id, p1.id)

  const other = repo.createLoan({ coupleId: couple.id, lender: b.id, borrower: a.id, title: 'อีกก้อน', principal: 100000, installment: 50000, count: 2, firstDue: '2027-02-01', createdBy: b.id })
  assert.throws(() => repo.updateLoan(other.id, { status: 'active' }, a.id), /UNIQUE/)
})

test('retention: สลิปค่าผ่อนของหนี้ที่เปิดไม่ถูกลบ · ปิดแล้วนับวันเก็บจาก closed_at', () => {
  const t = makeCtx({ now: Date.parse('2027-12-01T10:00:00+07:00') })
  const couple = t.repo.createCouple('C_fake_group')
  const a = t.repo.addMember(couple.id, 'U_fake_a', 'เอ')
  const b = t.repo.addMember(couple.id, 'U_fake_b', 'บี')
  t.repo.updateCouple(couple.id, { slip_retention_days: 30 }, null)
  mkdirSync(join(t.dir, 'slips', String(couple.id)), { recursive: true })
  const mk = (name: string) => {
    writeFileSync(join(t.dir, 'slips', String(couple.id), name), 'x')
    return t.repo.createSlip({ couple_id: couple.id, member_id: b.id, image_path: `slips/${couple.id}/${name}`, amount_satang: 210000, created_at: '2027-01-05T03:00:00.000Z' })
  }
  const loanSlip = mk('loan.png')
  const plain = mk('plain.png')
  const loan = t.repo.createLoan({ coupleId: couple.id, lender: a.id, borrower: b.id, title: 'ยืม', principal: 1200000, installment: 210000, count: 6, firstDue: '2027-01-05', createdBy: a.id })
  t.repo.updateLoan(loan.id, { status: 'active' }, b.id)
  t.repo.addLoanPayment({ loanId: loan.id, amount: 210000, paidAt: '2027-01-05T03:00:00Z', source: 'slip', slipId: loanSlip.id, createdBy: b.id })

  assert.deepEqual(runRetention(t.ctx), { slips: 1, qr: 0 })
  assert.ok(existsSync(join(t.dir, loanSlip.image_path!)), 'สลิปค่าผ่อนของหนี้ที่เปิดต้องอยู่')
  assert.equal(t.repo.slip(plain.id)!.image_path, null)

  // ปิดเมื่อ 10 วันก่อน → ยังไม่ครบ 30 วัน
  t.repo.updateLoan(loan.id, { status: 'closed', closed_at: '2027-11-21T00:00:00Z', forgiven_at: '2027-11-21T00:00:00Z' }, a.id)
  assert.equal(runRetention(t.ctx).slips, 0)
  t.clock.t = Date.parse('2027-12-25T10:00:00+07:00')
  assert.equal(runRetention(t.ctx).slips, 1)
  assert.equal(t.repo.slip(loanSlip.id)!.image_path, null)
})

test('ลบทั้งหมด → ไม่เหลือ loans / loan_payments / loan_reminders', () => {
  const t = makeCtx()
  const couple = t.repo.createCouple('C_fake_group')
  const a = t.repo.addMember(couple.id, 'U_fake_a', 'เอ')
  const b = t.repo.addMember(couple.id, 'U_fake_b', 'บี')
  const loan = t.repo.createLoan({ coupleId: couple.id, lender: a.id, borrower: b.id, title: 'ยืม', principal: 1200000, installment: 210000, count: 6, firstDue: '2027-01-05', createdBy: a.id })
  t.repo.updateLoan(loan.id, { status: 'active' }, b.id)
  t.repo.addLoanPayment({ loanId: loan.id, amount: 210000, paidAt: '2027-01-05T03:00:00Z', source: 'manual', createdBy: a.id })
  t.repo.db.prepare("INSERT INTO loan_reminders (loan_id, due, kind) VALUES (?, '2027-02-05', 'pre')").run(loan.id)
  wipeCouple(t.ctx, couple.id, a.id)
  for (const tbl of ['loans', 'loan_payments', 'loan_reminders']) {
    assert.equal((t.repo.db.prepare(`SELECT COUNT(*) AS n FROM ${tbl}`).get() as { n: number }).n, 0, tbl)
  }
})
