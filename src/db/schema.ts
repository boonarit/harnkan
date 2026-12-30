import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const NOW = `(strftime('%Y-%m-%dT%H:%M:%SZ','now'))`

// migrations แบบลำดับเลข: index + 1 = user_version · เพิ่มท้ายเท่านั้น ห้ามแก้ของเก่า
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE couples (
    id INTEGER PRIMARY KEY,
    line_group_id TEXT NOT NULL UNIQUE,
    settle_time TEXT NOT NULL DEFAULT '21:00',
    min_transfer INTEGER NOT NULL DEFAULT 5000,
    default_split TEXT NOT NULL DEFAULT 'half',
    created_at TEXT NOT NULL DEFAULT ${NOW}
  );
  CREATE TABLE members (
    id INTEGER PRIMARY KEY,
    couple_id INTEGER NOT NULL REFERENCES couples(id) ON DELETE CASCADE,
    line_user_id TEXT NOT NULL,
    display_name TEXT NOT NULL,
    promptpay_id TEXT,
    bank_names TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT ${NOW},
    UNIQUE (couple_id, line_user_id)
  );
  CREATE TABLE slips (
    id INTEGER PRIMARY KEY,
    couple_id INTEGER NOT NULL REFERENCES couples(id) ON DELETE CASCADE,
    member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    image_path TEXT,
    qr_trans_ref TEXT UNIQUE,
    bank TEXT,
    amount_satang INTEGER,
    sender_name TEXT,
    receiver_name TEXT,
    ai_json TEXT,
    confidence REAL,
    kind TEXT NOT NULL DEFAULT 'unknown' CHECK (kind IN ('expense','settlement','unknown')),
    status TEXT NOT NULL DEFAULT 'done' CHECK (status IN ('pending','await_amount','done')),
    created_at TEXT NOT NULL DEFAULT ${NOW}
  );
  CREATE TABLE expenses (
    id INTEGER PRIMARY KEY,
    couple_id INTEGER NOT NULL REFERENCES couples(id) ON DELETE CASCADE,
    paid_by INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    amount_satang INTEGER NOT NULL CHECK (amount_satang >= 0),
    merchant TEXT NOT NULL,
    category TEXT,
    occurred_at TEXT NOT NULL,
    day TEXT NOT NULL,
    split_mode TEXT NOT NULL CHECK (split_mode IN ('half','mine','theirs','treat','ratio')),
    ratio INTEGER CHECK (ratio BETWEEN 0 AND 100),
    source TEXT NOT NULL CHECK (source IN ('text','slip','manual')),
    slip_id INTEGER REFERENCES slips(id) ON DELETE SET NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','deleted')),
    created_by INTEGER REFERENCES members(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT ${NOW}
  );
  CREATE INDEX expenses_couple_day ON expenses (couple_id, day);
  CREATE TABLE expense_shares (
    expense_id INTEGER NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
    member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    share_satang INTEGER NOT NULL,
    PRIMARY KEY (expense_id, member_id)
  );
  CREATE TABLE daily_summaries (
    id INTEGER PRIMARY KEY,
    couple_id INTEGER NOT NULL REFERENCES couples(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    net_satang INTEGER NOT NULL,
    carried_in INTEGER NOT NULL DEFAULT 0,
    paid_satang INTEGER NOT NULL DEFAULT 0,
    action TEXT NOT NULL CHECK (action IN ('zero','carry','request')),
    qr_token TEXT,
    sent_message_id TEXT,
    settled INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT ${NOW},
    UNIQUE (couple_id, date)
  );
  CREATE TABLE settlements (
    id INTEGER PRIMARY KEY,
    couple_id INTEGER NOT NULL REFERENCES couples(id) ON DELETE CASCADE,
    from_member INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    to_member INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    amount_satang INTEGER NOT NULL CHECK (amount_satang > 0),
    day TEXT NOT NULL,
    summary_id INTEGER REFERENCES daily_summaries(id) ON DELETE SET NULL,
    slip_id INTEGER REFERENCES slips(id) ON DELETE SET NULL,
    created_by INTEGER REFERENCES members(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT ${NOW}
  );
  CREATE TABLE adjustments (
    id INTEGER PRIMARY KEY,
    couple_id INTEGER NOT NULL REFERENCES couples(id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    delta_satang INTEGER NOT NULL,
    expense_id INTEGER REFERENCES expenses(id) ON DELETE CASCADE,
    reason TEXT,
    created_at TEXT NOT NULL DEFAULT ${NOW}
  );
  CREATE TABLE audit_log (
    id INTEGER PRIMARY KEY,
    couple_id INTEGER REFERENCES couples(id) ON DELETE CASCADE,
    entity TEXT NOT NULL,
    entity_id INTEGER,
    member_id INTEGER,
    action TEXT NOT NULL,
    before_json TEXT,
    after_json TEXT,
    at TEXT NOT NULL DEFAULT ${NOW}
  );
  `,
  // 2: ค่าจูนต่อคู่ (null = ใช้ค่าจาก env)
  `
  ALTER TABLE couples ADD COLUMN ai_daily_cap INTEGER CHECK (ai_daily_cap >= 0);
  ALTER TABLE couples ADD COLUMN slip_retention_days INTEGER CHECK (slip_retention_days >= 1);
  `,
  // 3 (B17): เพิ่มอย่างเดียว — ข้อมูลเดิมได้ค่าเริ่มต้น (settlement เดิม = active/transfer · สลิปเดิม = นับ)
  `
  ALTER TABLE members ADD COLUMN account_suffixes TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE settlements ADD COLUMN status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','deleted'));
  ALTER TABLE settlements ADD COLUMN kind TEXT NOT NULL DEFAULT 'transfer' CHECK (kind IN ('transfer','manual_close'));
  ALTER TABLE slips ADD COLUMN rule TEXT;
  ALTER TABLE slips ADD COLUMN ignored INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE couples ADD COLUMN stale_slip_hours INTEGER CHECK (stale_slip_hours >= 0);
  ALTER TABLE couples ADD COLUMN pending_answer_hours INTEGER CHECK (pending_answer_hours >= 1);
  ALTER TABLE couples ADD COLUMN onboard_nudged_on TEXT;
  `,
  // 4 (B18): เพิ่มอย่างเดียว — หน้าต่างเตือนรายการซ้ำ (null = ค่าเริ่ม 10 นาที · 0 = ปิด) · บัญชีรับเงินสำหรับคนที่ไม่ผูกพร้อมเพย์
  `
  ALTER TABLE couples ADD COLUMN dup_window_minutes INTEGER CHECK (dup_window_minutes >= 0);
  ALTER TABLE members ADD COLUMN bank_name TEXT;
  ALTER TABLE members ADD COLUMN bank_account TEXT;
  `,
  // 5 (B19): เพิ่มอย่างเดียว — ใครเลี้ยง (split_mode มี CHECK เดิมแก้ไม่ได้) · ข้อมูลเดิม = null → treat เดิมแสดงเป็น "<คนจ่าย>เลี้ยง" ยอดเท่าเดิม
  `
  ALTER TABLE expenses ADD COLUMN treated_by INTEGER REFERENCES members(id) ON DELETE SET NULL;
  `,
  // 6 (B21): หนี้ผ่อน — ตารางใหม่ล้วน แยกจาก ledger หารกัน · active ได้ 1 ต่อคู่
  // forgiven_at = ยกหนี้ที่เหลือ (status closed) · remind = เปิด/ปิดเตือน · snooze_until = เลื่อนเตือนงวดนี้ (B24)
  // loan_payments.status pending = ผู้ผ่อนบันทึกจ่ายไม่มีสลิป รอผู้ให้ยืมยืนยัน (ไม่นับ)
  `
  CREATE TABLE loans (
    id INTEGER PRIMARY KEY,
    couple_id INTEGER NOT NULL REFERENCES couples(id) ON DELETE CASCADE,
    lender INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    borrower INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    principal_satang INTEGER NOT NULL CHECK (principal_satang > 0),
    installment_satang INTEGER NOT NULL CHECK (installment_satang > 0),
    count INTEGER NOT NULL CHECK (count BETWEEN 1 AND 120),
    first_due TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','closed','cancelled')),
    remind INTEGER NOT NULL DEFAULT 1,
    snooze_until TEXT,
    created_by INTEGER REFERENCES members(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT ${NOW},
    confirmed_at TEXT,
    closed_at TEXT,
    cancelled_at TEXT,
    forgiven_at TEXT
  );
  CREATE UNIQUE INDEX loans_one_active ON loans (couple_id) WHERE status = 'active';
  CREATE TABLE loan_payments (
    id INTEGER PRIMARY KEY,
    loan_id INTEGER NOT NULL REFERENCES loans(id) ON DELETE CASCADE,
    slip_id INTEGER REFERENCES slips(id) ON DELETE SET NULL,
    amount_satang INTEGER NOT NULL CHECK (amount_satang > 0),
    paid_at TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('slip','manual','prior')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('pending','active','deleted')),
    created_by INTEGER REFERENCES members(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT ${NOW}
  );
  CREATE UNIQUE INDEX loan_payments_slip ON loan_payments (slip_id) WHERE status = 'active' AND slip_id IS NOT NULL;
  CREATE TABLE loan_reminders (
    id INTEGER PRIMARY KEY,
    loan_id INTEGER NOT NULL REFERENCES loans(id) ON DELETE CASCADE,
    due TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('pre','late2','late7')),
    sent_at TEXT NOT NULL DEFAULT ${NOW},
    UNIQUE (loan_id, due, kind)
  );
  `,
  // 7 (B25): บัญชียืมสะสม — ตารางใหม่ล้วน แยกจาก ledger และหนี้ผ่อน · active ได้ 1 ต่อคู่
  // last_remind = วันครบรอบล่าสุดที่ส่งการ์ดรายเดือนแล้ว · entries.pending = คืนไม่มีสลิป รอผู้ให้ยืมยืนยัน (ไม่นับ)
  `
  CREATE TABLE debts (
    id INTEGER PRIMARY KEY,
    couple_id INTEGER NOT NULL REFERENCES couples(id) ON DELETE CASCADE,
    lender INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    borrower INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','closed','cancelled')),
    remind INTEGER NOT NULL DEFAULT 1,
    remind_day INTEGER NOT NULL DEFAULT 1 CHECK (remind_day BETWEEN 1 AND 31),
    target_satang INTEGER CHECK (target_satang > 0),
    last_remind TEXT,
    created_by INTEGER REFERENCES members(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT ${NOW},
    confirmed_at TEXT,
    closed_at TEXT,
    cancelled_at TEXT
  );
  CREATE UNIQUE INDEX debts_one_active ON debts (couple_id) WHERE status = 'active';
  CREATE TABLE debt_entries (
    id INTEGER PRIMARY KEY,
    debt_id INTEGER NOT NULL REFERENCES debts(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('opening','borrow','repay')),
    amount_satang INTEGER NOT NULL CHECK (amount_satang > 0),
    note TEXT,
    occurred_at TEXT NOT NULL,
    slip_id INTEGER REFERENCES slips(id) ON DELETE SET NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('pending','active','deleted')),
    created_by INTEGER REFERENCES members(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT ${NOW},
    deleted_by INTEGER REFERENCES members(id) ON DELETE SET NULL,
    deleted_at TEXT
  );
  CREATE INDEX debt_entries_debt ON debt_entries (debt_id);
  CREATE UNIQUE INDEX debt_entries_slip ON debt_entries (slip_id) WHERE status = 'active' AND slip_id IS NOT NULL;
  `,
  // 8 (B28): คืนเท่ารายการที่ยืม · pays_id = รายการยืมที่การคืนนี้จ่าย (null = คืนเป็นก้อน) · ไม่มีผลต่อยอด
  `
  ALTER TABLE debt_entries ADD COLUMN pays_id INTEGER REFERENCES debt_entries(id) ON DELETE SET NULL;
  `,
]

export function openDb(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;')
  migrate(db)
  return db
}

export function migrate(db: DatabaseSync): number {
  const { user_version } = db.prepare('PRAGMA user_version').get() as { user_version: number }
  for (let v = user_version; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN')
    try {
      db.exec(MIGRATIONS[v])
      db.exec(`PRAGMA user_version = ${v + 1}`)
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  }
  return MIGRATIONS.length
}

// npm run migrate: เปิด DB (สร้าง/ย้าย schema) แล้วปิด
if (process.argv[1]?.endsWith('schema.ts')) {
  const { loadConfig } = await import('../config.ts')
  const { join } = await import('node:path')
  const cfg = loadConfig()
  const db = openDb(join(cfg.dataDir, 'harnkan.db'))
  console.log(JSON.stringify({ job: 'migrate', user_version: (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version }))
  db.close()
}
