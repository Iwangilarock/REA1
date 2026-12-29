import { randomUUID } from "node:crypto";
import type { Queryable } from "./db.js";

export type AccountType = "ASSET" | "LIABILITY" | "EQUITY" | "REVENUE" | "EXPENSE";
export type NormalBalance = "DEBIT" | "CREDIT";

export const NORMAL: Record<AccountType, NormalBalance> = {
  ASSET: "DEBIT",
  EXPENSE: "DEBIT",
  LIABILITY: "CREDIT",
  EQUITY: "CREDIT",
  REVENUE: "CREDIT",
};

export class LedgerError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "LedgerError";
    this.status = status;
  }
}

const SCALE = 10000n;

export function dec(v: string | number | bigint): bigint {
  const s = String(v).trim();
  if (!/^-?\d+(\.\d+)?$/.test(s)) throw new LedgerError(`Invalid amount: ${s}`);
  const neg = s.startsWith("-");
  const [intPart, fracRaw = ""] = (neg ? s.slice(1) : s).split(".");
  if (fracRaw.length > 4) throw new LedgerError(`Too many decimals: ${s}`);
  const frac = (fracRaw + "0000").slice(0, 4);
  const n = BigInt(intPart || "0") * SCALE + BigInt(frac);
  return neg ? -n : n;
}

export function fmt(n: bigint): string {
  const neg = n < 0n;
  const a = neg ? -n : n;
  const int = a / SCALE;
  const frac = (a % SCALE).toString().padStart(4, "0");
  return `${neg ? "-" : ""}${int}.${frac}`;
}

export interface JournalLineInput {
  accountId: string;
  debit?: string | number | bigint;
  credit?: string | number | bigint;
  branchId?: string | null;
  departmentId?: string | null;
  projectId?: string | null;
}

export interface PostJournalInput {
  companyId: string;
  date: string;
  memo?: string;
  source?: string;
  userId?: string | null;
  lines: JournalLineInput[];
  allowClosed?: boolean;
}

export interface PostJournalResult {
  id: string;
  number: string;
}

function isDateStr(s: unknown): s is string {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

const ROMAN_MONTHS = ["I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI", "XII"];

export function validateNumberingPattern(pattern: unknown): void {
  if (typeof pattern !== "string" || pattern.length === 0) {
    throw new LedgerError("Invalid numbering pattern", 400);
  }
  resolveNumberingPattern("X", pattern, "2000-01-01", 1);
}

export function resolveNumberingPattern(prefix: string, pattern: string, date: string, seq: number): string {
  if (typeof pattern !== "string" || pattern.length === 0) {
    throw new LedgerError("Invalid numbering pattern", 400);
  }
  const [y, m, d] = date.split("-");
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "}") throw new LedgerError("Invalid numbering pattern", 400);
    if (ch !== "{") {
      out += ch;
      continue;
    }
    const end = pattern.indexOf("}", i + 1);
    if (end === -1) throw new LedgerError("Invalid numbering pattern", 400);
    const token = pattern.slice(i + 1, end);
    if (token.includes("{")) throw new LedgerError("Invalid numbering pattern", 400);
    if (token === "PREFIX") out += prefix;
    else if (token === "YYYY") out += y;
    else if (token === "YY") out += y.slice(2);
    else if (token === "MM") out += m;
    else if (token === "DD") out += d;
    else if (token === "ROMAN") out += ROMAN_MONTHS[Number(m) - 1];
    else if (token === "SEQ") out += String(seq);
    else {
      const match = /^SEQ:(\d+)$/.exec(token);
      const n = match ? Number(match[1]) : NaN;
      if (!match || n < 1 || n > 10) throw new LedgerError("Invalid numbering pattern", 400);
      out += String(seq).padStart(n, "0");
    }
    i = end;
  }
  return out;
}

export function numberingPeriodKey(resetPeriod: string, date: string): string {
  if (resetPeriod === "NONE") return "ALL";
  if (resetPeriod === "DAILY") return date;
  if (resetPeriod === "MONTHLY") return date.slice(0, 7);
  return date.slice(0, 4);
}

export async function nextNumber(
  db: Queryable,
  companyId: string,
  prefix: string,
  table = "journals",
  date?: string,
  userId?: string | null,
): Promise<string> {
  const fmtRes = await db.query<{ pattern: string; reset_period: string; allowed_user_ids: unknown }>(
    `SELECT pattern, reset_period, allowed_user_ids FROM numbering_formats
      WHERE company_id = $1 AND prefix = $2 AND is_active = true`,
    [companyId, prefix],
  );
  const format = fmtRes.rows[0];
  if (!format) {
    const rows = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM ${table} WHERE company_id = $1 AND number LIKE $2`,
      [companyId, `${prefix}-%`],
    );
    const n = (rows.rows[0]?.n ?? 0) + 1;
    return `${prefix}-${String(n).padStart(6, "0")}`;
  }
  const allowed = Array.isArray(format.allowed_user_ids)
    ? format.allowed_user_ids.map(String)
    : typeof format.allowed_user_ids === "string"
      ? (() => { try { const p = JSON.parse(format.allowed_user_ids as string); return Array.isArray(p) ? p.map(String) : []; } catch { return []; } })()
      : [];
  if (allowed.length) {
    if (!userId) throw new LedgerError("User is not allowed to use this numbering format", 403);
    const member = await db.query<{ role: string }>(
      `SELECT role FROM memberships WHERE company_id = $1 AND user_id = $2`,
      [companyId, userId],
    );
    const role = member.rows[0]?.role;
    if (!role || (!["OWNER", "ADMIN"].includes(role) && !allowed.includes(userId))) {
      throw new LedgerError("User is not allowed to use this numbering format", 403);
    }
  }
  const refDate = date ? date : new Date().toISOString().slice(0, 10);
  if (!isDateStr(refDate)) throw new LedgerError("Invalid date", 400);
  validateNumberingPattern(format.pattern);
  const periodKey = numberingPeriodKey(format.reset_period, refDate);
  const counter = await db.query<{ last_number: number }>(
    `INSERT INTO numbering_counters (company_id, prefix, period_key, last_number)
     VALUES ($1,$2,$3,1)
     ON CONFLICT (company_id, prefix, period_key)
     DO UPDATE SET last_number = numbering_counters.last_number + 1, updated_at = now()
     RETURNING last_number`,
    [companyId, prefix, periodKey],
  );
  const seq = Number(counter.rows[0].last_number);
  return resolveNumberingPattern(prefix, format.pattern, refDate, seq);
}

export async function getClosedThroughDate(db: Queryable, companyId: string): Promise<string | null> {
  const r = await db.query<{ period: string }>(
    `SELECT max(period) AS period FROM period_closings WHERE company_id = $1`,
    [companyId],
  );
  const period = r.rows[0]?.period;
  if (!period) return null;
  const [y, m] = period.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${period}-${String(last).padStart(2, "0")}`;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeDimensionId(v: string | null | undefined): string | null {
  if (v === undefined || v === null || v === "") return null;
  return String(v);
}

export async function postJournal(db: Queryable, input: PostJournalInput): Promise<PostJournalResult> {
  if (input.allowClosed !== true) {
    const closedThrough = await getClosedThroughDate(db, input.companyId);
    if (closedThrough && input.date <= closedThrough) throw new LedgerError("Period is closed", 409);
  }
  const lines = input.lines ?? [];
  if (lines.length < 2) throw new LedgerError("Journal requires at least two lines");

  let debit = 0n;
  let credit = 0n;
  const normalized = lines.map((l) => {
    const d = dec(l.debit ?? "0");
    const c = dec(l.credit ?? "0");
    if (d < 0n || c < 0n) throw new LedgerError("Debit/credit must be non-negative");
    if (d > 0n && c > 0n) throw new LedgerError("Line cannot have both debit and credit");
    if (d === 0n && c === 0n) throw new LedgerError("Line must have debit or credit");
    debit += d;
    credit += c;
    return {
      accountId: l.accountId,
      debit: d,
      credit: c,
      branchId: normalizeDimensionId(l.branchId),
      departmentId: normalizeDimensionId(l.departmentId),
      projectId: normalizeDimensionId(l.projectId),
    };
  });

  if (debit !== credit) throw new LedgerError("Journal is not balanced", 400);

  const dimChecks = [
    { key: "branchId" as const, table: "branches", label: "Branch" },
    { key: "departmentId" as const, table: "departments", label: "Department" },
    { key: "projectId" as const, table: "projects", label: "Project" },
  ];
  const checked = new Set<string>();
  for (const l of normalized) {
    for (const dc of dimChecks) {
      const id = l[dc.key];
      if (!id) continue;
      const cacheKey = `${dc.table}:${id}`;
      if (checked.has(cacheKey)) continue;
      if (!UUID_RE.test(id)) throw new LedgerError(`${dc.label} not found`, 400);
      const found = await db.query(`SELECT id FROM ${dc.table} WHERE id = $1 AND company_id = $2`, [
        id,
        input.companyId,
      ]);
      if (!found.rows.length) throw new LedgerError(`${dc.label} not found`, 400);
      checked.add(cacheKey);
    }
  }

  const number = await nextNumber(db, input.companyId, input.source?.toUpperCase() || "JV", "journals", input.date, input.userId ?? undefined);
  const id = randomUUID();
  await db.query(
    `INSERT INTO journals (id, company_id, number, date, memo, status, source, created_by)
     VALUES ($1,$2,$3,$4,$5,'POSTED',$6,$7)`,
    [id, input.companyId, number, input.date, input.memo ?? "", input.source ?? "manual", input.userId ?? null],
  );
  for (const l of normalized) {
    await db.query(
      `INSERT INTO journal_lines (id, journal_id, company_id, account_id, debit, credit,
                                   branch_id, department_id, project_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        randomUUID(),
        id,
        input.companyId,
        l.accountId,
        fmt(l.debit),
        fmt(l.credit),
        l.branchId,
        l.departmentId,
        l.projectId,
      ],
    );
  }
  return { id, number };
}

export async function reverseJournal(
  db: Queryable,
  companyId: string,
  journalId: string,
  opts: { userId?: string | null; date?: string; memo?: string } = {},
): Promise<PostJournalResult> {
  const j = await db.query<{ id: string; number: string; date: string | Date; memo: string; status: string }>(
    `SELECT id, number, date, memo, status FROM journals WHERE id = $1 AND company_id = $2`,
    [journalId, companyId],
  );
  const journal = j.rows[0];
  if (!journal) throw new LedgerError("Journal not found", 404);
  if (journal.status === "VOID") throw new LedgerError("Journal already void");

  const l = await db.query<{
    account_id: string;
    debit: string;
    credit: string;
    branch_id: string | null;
    department_id: string | null;
    project_id: string | null;
  }>(
    `SELECT account_id, debit, credit, branch_id, department_id, project_id
       FROM journal_lines WHERE journal_id = $1`,
    [journalId],
  );
  const lines: JournalLineInput[] = l.rows.map((r) => ({
    accountId: r.account_id,
    debit: r.credit,
    credit: r.debit,
    branchId: r.branch_id,
    departmentId: r.department_id,
    projectId: r.project_id,
  }));

  const date =
    opts.date ??
    (journal.date instanceof Date ? journal.date.toISOString().slice(0, 10) : String(journal.date).slice(0, 10));
  const res = await postJournal(db, {
    companyId,
    date,
    memo: opts.memo ?? `Reversal of ${journal.number}`,
    source: "JV",
    userId: opts.userId ?? null,
    lines,
  });

  await db.query(`UPDATE journals SET status = 'VOID' WHERE id = $1 AND company_id = $2`, [journalId, companyId]);
  await audit(db, {
    companyId,
    userId: opts.userId ?? null,
    action: "VOID",
    entity: "journal",
    entityId: journalId,
    detail: { reversedBy: res.number },
  });
  return res;
}

export async function audit(
  db: Queryable,
  input: {
    companyId: string;
    userId?: string | null;
    action: string;
    entity: string;
    entityId?: string | null;
    detail?: Record<string, unknown>;
  },
): Promise<void> {
  await db.query(
    `INSERT INTO audit_log (id, company_id, user_id, action, entity, entity_id, detail)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [
      randomUUID(),
      input.companyId,
      input.userId ?? null,
      input.action,
      input.entity,
      input.entityId ?? null,
      JSON.stringify(input.detail ?? {}),
    ],
  );
}

export const DEFAULT_COA: { code: string; name: string; type: AccountType }[] = [
  { code: "1100", name: "Kas", type: "ASSET" },
  { code: "1110", name: "Bank", type: "ASSET" },
  { code: "1150", name: "PPN Masukan", type: "ASSET" },
  { code: "1160", name: "PPh 23 Dibayar Dimuka", type: "ASSET" },
  { code: "1170", name: "Piutang Karyawan", type: "ASSET" },
  { code: "1190", name: "Piutang Belum Ditagih", type: "ASSET" },
  { code: "1200", name: "Piutang Usaha", type: "ASSET" },
  { code: "1250", name: "Uang Muka Pembelian", type: "ASSET" },
  { code: "1255", name: "Pembelian Aset Perantara", type: "ASSET" },
  { code: "1300", name: "Persediaan", type: "ASSET" },
  { code: "1350", name: "Barang Dalam Proses", type: "ASSET" },
  { code: "1500", name: "Aset Tetap", type: "ASSET" },
  { code: "1510", name: "Akumulasi Penyusutan", type: "ASSET" },
  { code: "1520", name: "Aset Tak Berwujud", type: "ASSET" },
  { code: "1530", name: "Akumulasi Amortisasi", type: "ASSET" },
  { code: "1540", name: "Sewa Dibayar Dimuka", type: "ASSET" },
  { code: "1550", name: "Renovasi Bangunan", type: "ASSET" },
  { code: "2100", name: "Utang Usaha", type: "LIABILITY" },
  { code: "2110", name: "PPN Keluaran", type: "LIABILITY" },
  { code: "2120", name: "Utang Bank", type: "LIABILITY" },
  { code: "2130", name: "Uang Muka Penjualan", type: "LIABILITY" },
  { code: "2150", name: "Utang Belum Ditagih", type: "LIABILITY" },
  { code: "2160", name: "Utang Beban", type: "LIABILITY" },
  { code: "2200", name: "Utang Pajak", type: "LIABILITY" },
  { code: "3100", name: "Modal", type: "EQUITY" },
  { code: "3200", name: "Laba Ditahan", type: "EQUITY" },
  { code: "4100", name: "Pendapatan Penjualan", type: "REVENUE" },
  { code: "4200", name: "Pendapatan Lain", type: "REVENUE" },
  { code: "4210", name: "Retur & Potongan Penjualan", type: "REVENUE" },
  { code: "5100", name: "Harga Pokok Penjualan", type: "EXPENSE" },
  { code: "5210", name: "Beban Tenaga Kerja", type: "EXPENSE" },
  { code: "5220", name: "Beban Overhead Pabrik", type: "EXPENSE" },
  { code: "5230", name: "Beban Marketplace", type: "EXPENSE" },
  { code: "5320", name: "Selisih Harga Pokok Produksi", type: "EXPENSE" },
  { code: "5990", name: "Selisih Persediaan", type: "EXPENSE" },
  { code: "6100", name: "Beban Gaji", type: "EXPENSE" },
  { code: "6200", name: "Beban Sewa", type: "EXPENSE" },
  { code: "6240", name: "Beban Bunga Pinjaman", type: "EXPENSE" },
  { code: "6300", name: "Beban Penyusutan", type: "EXPENSE" },
  { code: "6320", name: "Beban Amortisasi", type: "EXPENSE" },
  { code: "6900", name: "Beban Lain", type: "EXPENSE" },
];

export async function seedDefaultCoa(db: Queryable, companyId: string): Promise<void> {
  for (const a of DEFAULT_COA) {
    await db.query(
      `INSERT INTO accounts (id, company_id, code, name, type, normal)
       VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (company_id, code) DO NOTHING`,
      [randomUUID(), companyId, a.code, a.name, a.type, NORMAL[a.type]],
    );
  }
}

export const DEFAULT_BANK_ACCOUNTS: { name: string; kind: "CASH" | "BANK"; code: string }[] = [
  { name: "Kas", kind: "CASH", code: "1100" },
  { name: "Bank", kind: "BANK", code: "1110" },
];

export async function seedDefaultBankAccounts(db: Queryable, companyId: string): Promise<void> {
  for (const b of DEFAULT_BANK_ACCOUNTS) {
    const acc = await db.query<{ id: string }>(
      `SELECT id FROM accounts WHERE company_id = $1 AND code = $2`,
      [companyId, b.code],
    );
    if (!acc.rows.length) continue;
    await db.query(
      `INSERT INTO bank_accounts (id, company_id, name, account_id, kind)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT (company_id, name) DO NOTHING`,
      [randomUUID(), companyId, b.name, acc.rows[0].id, b.kind],
    );
  }
}
