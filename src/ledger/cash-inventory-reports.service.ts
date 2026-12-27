// F76: laporan kas & bank lanjutan dan persediaan (daftar kas, rekening koran,
// arus kas per akun, rekonsiliasi bank, status rekonsiliasi, giro mundur, ringkasan
// & rincian pembayaran/penerimaan per bank, kartu stok, nilai persediaan, umur
// persediaan, ketersediaan stok).
import type { Queryable } from "../db.js";
import { dec, fmt, LedgerError } from "../ledger.js";
import { requireDate, requireRange } from "./reports.service.js";
import { getModulePreferenceValues } from "./module-preferences.service.js";
import { replayFifo } from "./inventory.service.js";

type Cell = string | number | null;
type Table = { filename: string; header: string[]; rows: Cell[][] };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const AGE_BUCKET_KEYS = ["0-30", "31-60", "61-90", "91-180", ">180"] as const;
export type AgeBucket = string;

function agingBucketKeys(days: number): string[] {
  return [`0-${days}`, `${days + 1}-${days * 2}`, `${days * 2 + 1}-${days * 3}`, `${days * 3 + 1}-${days * 6}`, `>${days * 6}`];
}

async function inventoryAgingConfig(db: Queryable, companyId: string): Promise<{ days: number; keys: string[] }> {
  const p = await getModulePreferenceValues(db, companyId, "general");
  const raw = Number(p.defaultInventoryAgingDays);
  const days = Number.isInteger(raw) && raw >= 1 ? raw : 30;
  return { days, keys: agingBucketKeys(days) };
}

export type CashKindFilter = "ALL" | "RECEIPT" | "PAYMENT" | "TRANSFER" | "TRANSFER_IN";
const CASH_KINDS: CashKindFilter[] = ["ALL", "RECEIPT", "PAYMENT", "TRANSFER", "TRANSFER_IN"];

function dateStr(v: string | Date | null | undefined): string {
  if (v === null || v === undefined) return "";
  return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
}

function dayDiff(from: string, to: string): number {
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  return Math.round((b - a) / 86400000);
}

function todayStr(): string {
  return new Date().toISOString().slice(0, 10);
}

function optUuid(v: string | undefined, label: string): string | null {
  const s = (v ?? "").trim();
  if (!s) return null;
  if (!UUID_RE.test(s)) throw new LedgerError(`Invalid ${label}`, 400);
  return s;
}

function optAsOf(v: string | undefined): string {
  return v ? requireDate(v, "asOf") : todayStr();
}

function parseKind(v?: string): CashKindFilter {
  const k = ((v ?? "ALL").trim().toUpperCase() || "ALL") as CashKindFilter;
  if (!CASH_KINDS.includes(k)) {
    throw new LedgerError("Invalid kind (ALL, RECEIPT, PAYMENT, TRANSFER, TRANSFER_IN)", 400);
  }
  return k;
}

function parseStatusFilter(v?: string): "ALL" | "RECONCILED" | "UNRECONCILED" {
  const s = ((v ?? "ALL").trim().toUpperCase() || "ALL");
  if (s !== "ALL" && s !== "RECONCILED" && s !== "UNRECONCILED") {
    throw new LedgerError("Invalid status (ALL, RECONCILED, UNRECONCILED)", 400);
  }
  return s;
}

function parseBucket(v: string | undefined, keys: string[]): AgeBucket | null {
  const s = (v ?? "").trim();
  if (!s) return null;
  if (!keys.includes(s)) {
    throw new LedgerError(`Invalid bucket (${keys.join(", ")})`, 400);
  }
  return s;
}

function ageBucket(days: number, base: number): AgeBucket {
  if (days <= base) return `0-${base}`;
  if (days <= base * 2) return `${base + 1}-${base * 2}`;
  if (days <= base * 3) return `${base * 2 + 1}-${base * 3}`;
  if (days <= base * 6) return `${base * 3 + 1}-${base * 6}`;
  return `>${base * 6}`;
}

function ratio4(n: bigint, d: bigint): string {
  if (d === 0n) return "0.0000";
  return fmt((n * 10000n) / d);
}

function signedQty(type: string, qty: bigint): bigint {
  return type === "OUT" ? -qty : qty;
}

function signedAmount(type: string, amount: bigint): bigint {
  return type === "OUT" ? -amount : amount;
}

function directionOf(type: string): "IN" | "OUT" {
  return type === "RECEIPT" ? "IN" : "OUT";
}

function bankFilterSql(col: string, params: unknown[], bankId: string | null): string {
  if (!bankId) return "";
  params.push(bankId);
  return ` AND ${col} = $${params.length}`;
}

async function loadBanks(db: Queryable, companyId: string, bankAccountId?: string): Promise<BankRow[]> {
  const bankId = optUuid(bankAccountId, "bankAccountId");
  const params: unknown[] = [companyId];
  let where = "ba.company_id = $1";
  if (bankId) {
    params.push(bankId);
    where += ` AND ba.id = $2`;
  }
  const r = await db.query<BankRow>(
    `SELECT ba.id, ba.name, ba.kind, ba.account_number, ba.account_id,
            a.code AS account_code, a.name AS account_name
       FROM bank_accounts ba
       JOIN accounts a ON a.id = ba.account_id
      WHERE ${where}
      ORDER BY ba.kind, ba.name`,
    params,
  );
  if (bankId && !r.rows.length) throw new LedgerError("Bank account not found", 404);
  return r.rows;
}

async function accountBookBalance(
  db: Queryable,
  companyId: string,
  accountId: string,
  asOf: string,
): Promise<bigint> {
  const r = await db.query<{ bal: string }>(
    `SELECT COALESCE(SUM(jl.debit - jl.credit),0) AS bal
       FROM journal_lines jl
       JOIN journals j ON j.id = jl.journal_id
      WHERE jl.company_id = $1 AND jl.account_id = $2
        AND j.status = 'POSTED' AND j.date <= $3`,
    [companyId, accountId, asOf],
  );
  return dec(r.rows[0]?.bal ?? "0");
}

// ------------------------------------------------------------------ kas & bank

interface BankRow {
  id: string;
  name: string;
  kind: string;
  account_number: string | null;
  account_id: string;
  account_code: string;
  account_name: string;
}

export interface CashListRow {
  id: string;
  name: string;
  kind: string;
  accountNumber: string | null;
  accountId: string;
  accountCode: string;
  accountName: string;
  openingBalance: string;
  inflow: string;
  outflow: string;
  closingBalance: string;
  transactionCount: number;
}

export interface CashListReport {
  from: string;
  to: string;
  rows: CashListRow[];
  totals: { openingBalance: string; inflow: string; outflow: string; closingBalance: string };
}

export async function cashList(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  bankAccountId?: string,
): Promise<CashListReport> {
  const { from, to } = requireRange(fromRaw, toRaw);
  const banks = await loadBanks(db, companyId, bankAccountId);
  const rows: CashListRow[] = [];
  let tOpen = 0n;
  let tIn = 0n;
  let tOut = 0n;
  for (const b of banks) {
    const bal = await db.query<{ opening: string; inflow: string; outflow: string }>(
      `SELECT COALESCE(SUM(CASE WHEN j.date < $3 THEN jl.debit - jl.credit ELSE 0 END),0) AS opening,
              COALESCE(SUM(CASE WHEN j.date BETWEEN $3 AND $4 THEN jl.debit ELSE 0 END),0) AS inflow,
              COALESCE(SUM(CASE WHEN j.date BETWEEN $3 AND $4 THEN jl.credit ELSE 0 END),0) AS outflow
         FROM journal_lines jl
         JOIN journals j ON j.id = jl.journal_id
        WHERE jl.company_id = $1 AND jl.account_id = $2
          AND j.status = 'POSTED' AND j.date <= $4`,
      [companyId, b.account_id, from, to],
    );
    const cnt = await db.query<{ c: number }>(
      `SELECT COUNT(*)::int AS c
         FROM cash_transactions
        WHERE company_id = $1 AND bank_account_id = $2 AND status = 'POSTED'
          AND date BETWEEN $3 AND $4`,
      [companyId, b.id, from, to],
    );
    const opening = dec(bal.rows[0]?.opening ?? "0");
    const inflow = dec(bal.rows[0]?.inflow ?? "0");
    const outflow = dec(bal.rows[0]?.outflow ?? "0");
    const closing = opening + inflow - outflow;
    tOpen += opening;
    tIn += inflow;
    tOut += outflow;
    rows.push({
      id: b.id,
      name: b.name,
      kind: b.kind,
      accountNumber: b.account_number,
      accountId: b.account_id,
      accountCode: b.account_code,
      accountName: b.account_name,
      openingBalance: fmt(opening),
      inflow: fmt(inflow),
      outflow: fmt(outflow),
      closingBalance: fmt(closing),
      transactionCount: cnt.rows[0]?.c ?? 0,
    });
  }
  return {
    from,
    to,
    rows,
    totals: {
      openingBalance: fmt(tOpen),
      inflow: fmt(tIn),
      outflow: fmt(tOut),
      closingBalance: fmt(tOpen + tIn - tOut),
    },
  };
}

export async function cashListCsv(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  bankAccountId?: string,
): Promise<Table> {
  const rep = await cashList(db, companyId, fromRaw, toRaw, bankAccountId);
  return {
    filename: `daftar-kas-${rep.from}-${rep.to}.csv`,
    header: [
      "Nama",
      "Jenis",
      "No Rekening",
      "Kode Akun",
      "Nama Akun",
      "Saldo Awal",
      "Penerimaan",
      "Pengeluaran",
      "Saldo Akhir",
      "Jumlah Transaksi",
    ],
    rows: rep.rows.map((r) => [
      r.name,
      r.kind,
      r.accountNumber ?? "",
      r.accountCode,
      r.accountName,
      r.openingBalance,
      r.inflow,
      r.outflow,
      r.closingBalance,
      r.transactionCount,
    ]),
  };
}

export interface BankStatementRow {
  id: string;
  date: string;
  description: string;
  reference: string;
  status: string;
  amount: string;
  runningBalance: string;
  matchedTransactionId: string | null;
  matchedTransactionDate: string | null;
  matchedTransactionType: string | null;
  matchedTransactionMemo: string | null;
}

export interface BankStatementReport {
  bankAccountId: string;
  bankAccountName: string;
  accountCode: string;
  accountName: string;
  from: string;
  to: string;
  openingBalance: string;
  totalIn: string;
  totalOut: string;
  closingBalance: string;
  matchedCount: number;
  unmatchedCount: number;
  rows: BankStatementRow[];
}

export async function bankStatement(
  db: Queryable,
  companyId: string,
  bankAccountId: string | undefined,
  fromRaw?: string,
  toRaw?: string,
): Promise<BankStatementReport> {
  const bankId = optUuid(bankAccountId, "bankAccountId");
  if (!bankId) throw new LedgerError("bankAccountId required", 400);
  const banks = await loadBanks(db, companyId, bankId);
  const bank = banks[0];
  const { from, to } = requireRange(fromRaw, toRaw);
  const openRes = await db.query<{ opening: string }>(
    `SELECT COALESCE(SUM(amount),0) AS opening
       FROM bank_statement_lines
      WHERE company_id = $1 AND bank_account_id = $2 AND date < $3`,
    [companyId, bankId, from],
  );
  const lines = await db.query<{
    id: string;
    date: string | Date;
    description: string;
    reference: string;
    status: string;
    amount: string;
    matched_transaction_id: string | null;
    tx_date: string | Date | null;
    tx_type: string | null;
    tx_memo: string | null;
  }>(
    `SELECT bsl.id, bsl.date, bsl.description, bsl.reference, bsl.status, bsl.amount,
            bsl.matched_transaction_id,
            ct.date AS tx_date, ct.type AS tx_type, ct.memo AS tx_memo
       FROM bank_statement_lines bsl
       LEFT JOIN cash_transactions ct ON ct.id = bsl.matched_transaction_id
      WHERE bsl.company_id = $1 AND bsl.bank_account_id = $2
        AND bsl.date BETWEEN $3 AND $4
      ORDER BY bsl.date, bsl.created_at, bsl.id`,
    [companyId, bankId, from, to],
  );
  let running = dec(openRes.rows[0]?.opening ?? "0");
  const opening = running;
  let totalIn = 0n;
  let totalOut = 0n;
  let matchedCount = 0;
  let unmatchedCount = 0;
  const rows: BankStatementRow[] = [];
  for (const l of lines.rows) {
    const amt = dec(l.amount);
    if (amt >= 0n) totalIn += amt;
    else totalOut += -amt;
    running += amt;
    if (l.status === "MATCHED") matchedCount++;
    else unmatchedCount++;
    rows.push({
      id: l.id,
      date: dateStr(l.date),
      description: l.description,
      reference: l.reference,
      status: l.status,
      amount: fmt(amt),
      runningBalance: fmt(running),
      matchedTransactionId: l.matched_transaction_id,
      matchedTransactionDate: l.tx_date ? dateStr(l.tx_date) : null,
      matchedTransactionType: l.tx_type,
      matchedTransactionMemo: l.tx_memo,
    });
  }
  return {
    bankAccountId: bank.id,
    bankAccountName: bank.name,
    accountCode: bank.account_code,
    accountName: bank.account_name,
    from,
    to,
    openingBalance: fmt(opening),
    totalIn: fmt(totalIn),
    totalOut: fmt(totalOut),
    closingBalance: fmt(running),
    matchedCount,
    unmatchedCount,
    rows,
  };
}

export async function bankStatementCsv(
  db: Queryable,
  companyId: string,
  bankAccountId: string | undefined,
  fromRaw?: string,
  toRaw?: string,
): Promise<Table> {
  const rep = await bankStatement(db, companyId, bankAccountId, fromRaw, toRaw);
  return {
    filename: `rekening-koran-${rep.bankAccountName.replace(/\s+/g, "-")}-${rep.from}-${rep.to}.csv`,
    header: [
      "Bank",
      "Tanggal",
      "Deskripsi",
      "Referensi",
      "Status",
      "Masuk",
      "Keluar",
      "Saldo",
      "Tgl Transaksi Cocok",
      "Jenis Transaksi Cocok",
      "Memo Transaksi Cocok",
    ],
    rows: rep.rows.map((r) => {
      const amt = dec(r.amount);
      return [
        rep.bankAccountName,
        r.date,
        r.description,
        r.reference,
        r.status,
        amt > 0n ? fmt(amt) : "",
        amt < 0n ? fmt(-amt) : "",
        r.runningBalance,
        r.matchedTransactionDate ?? "",
        r.matchedTransactionType ?? "",
        r.matchedTransactionMemo ?? "",
      ];
    }),
  };
}

export async function cashFlowByAccount(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  bankAccountId?: string,
): Promise<CashListReport> {
  return cashList(db, companyId, fromRaw, toRaw, bankAccountId);
}

export async function cashFlowByAccountCsv(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  bankAccountId?: string,
): Promise<Table> {
  const table = await cashListCsv(db, companyId, fromRaw, toRaw, bankAccountId);
  return { ...table, filename: table.filename.replace("daftar-kas", "arus-kas-per-akun") };
}

export interface BankReconciliationAccount {
  bankAccountId: string;
  bankAccountName: string;
  accountCode: string;
  accountName: string;
  bookBalance: string;
  statementBalance: string;
  difference: string;
  unmatchedStatementCount: number;
  unmatchedStatementAmount: string;
  unreconciledTransactionCount: number;
  unreconciledTransactionAmount: string;
}

export interface BankReconciliationHistoryRow {
  id: string;
  date: string;
  bankAccountName: string;
  statementBalance: string;
  bookBalance: string;
  difference: string;
}

export interface BankReconciliationReport {
  from: string;
  to: string;
  accounts: BankReconciliationAccount[];
  reconciliations: BankReconciliationHistoryRow[];
  totals: { bookBalance: string; statementBalance: string; difference: string };
}

export async function bankReconciliation(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  bankAccountId?: string,
): Promise<BankReconciliationReport> {
  const { from, to } = requireRange(fromRaw, toRaw);
  const bankId = optUuid(bankAccountId, "bankAccountId");
  const banks = await loadBanks(db, companyId, bankId ?? undefined);
  const accounts: BankReconciliationAccount[] = [];
  let tBook = 0n;
  let tStmt = 0n;
  for (const b of banks) {
    const book = await accountBookBalance(db, companyId, b.account_id, to);
    const stmtRes = await db.query<{ stmt: string; unmatched_count: number; unmatched_amount: string }>(
      `SELECT COALESCE(SUM(amount),0) AS stmt,
              COUNT(*) FILTER (WHERE status = 'UNMATCHED')::int AS unmatched_count,
              COALESCE(SUM(amount) FILTER (WHERE status = 'UNMATCHED'),0) AS unmatched_amount
         FROM bank_statement_lines
        WHERE company_id = $1 AND bank_account_id = $2 AND date <= $3`,
      [companyId, b.id, to],
    );
    const txRes = await db.query<{ cnt: number; amt: string }>(
      `SELECT COUNT(*)::int AS cnt, COALESCE(SUM(amount),0) AS amt
         FROM cash_transactions
        WHERE company_id = $1 AND bank_account_id = $2 AND status = 'POSTED'
          AND reconciled_at IS NULL AND date <= $3`,
      [companyId, b.id, to],
    );
    const stmt = dec(stmtRes.rows[0]?.stmt ?? "0");
    tBook += book;
    tStmt += stmt;
    accounts.push({
      bankAccountId: b.id,
      bankAccountName: b.name,
      accountCode: b.account_code,
      accountName: b.account_name,
      bookBalance: fmt(book),
      statementBalance: fmt(stmt),
      difference: fmt(stmt - book),
      unmatchedStatementCount: stmtRes.rows[0]?.unmatched_count ?? 0,
      unmatchedStatementAmount: fmt(dec(stmtRes.rows[0]?.unmatched_amount ?? "0")),
      unreconciledTransactionCount: txRes.rows[0]?.cnt ?? 0,
      unreconciledTransactionAmount: fmt(dec(txRes.rows[0]?.amt ?? "0")),
    });
  }
  const params: unknown[] = [companyId, from, to];
  let where = "br.company_id = $1 AND br.statement_date BETWEEN $2 AND $3";
  if (bankId) {
    params.push(bankId);
    where += ` AND br.bank_account_id = $4`;
  }
  const hist = await db.query<{
    id: string;
    statement_date: string | Date;
    bank_name: string;
    statement_balance: string;
    book_balance: string;
    difference: string;
  }>(
    `SELECT br.id, br.statement_date, ba.name AS bank_name,
            br.statement_balance, br.book_balance, br.difference
       FROM bank_reconciliations br
       JOIN bank_accounts ba ON ba.id = br.bank_account_id
      WHERE ${where}
      ORDER BY br.statement_date, br.created_at`,
    params,
  );
  return {
    from,
    to,
    accounts,
    reconciliations: hist.rows.map((h) => ({
      id: h.id,
      date: dateStr(h.statement_date),
      bankAccountName: h.bank_name,
      statementBalance: fmt(dec(h.statement_balance)),
      bookBalance: fmt(dec(h.book_balance)),
      difference: fmt(dec(h.difference)),
    })),
    totals: {
      bookBalance: fmt(tBook),
      statementBalance: fmt(tStmt),
      difference: fmt(tStmt - tBook),
    },
  };
}

export async function bankReconciliationCsv(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  bankAccountId?: string,
): Promise<Table> {
  const rep = await bankReconciliation(db, companyId, fromRaw, toRaw, bankAccountId);
  return {
    filename: `rekonsiliasi-bank-${rep.from}-${rep.to}.csv`,
    header: [
      "Bank",
      "Kode Akun",
      "Saldo Buku",
      "Saldo Rekening Koran",
      "Selisih",
      "Baris Koran Belum Cocok",
      "Nilai Koran Belum Cocok",
      "Transaksi Belum Rekonsiliasi",
      "Nilai Transaksi Belum Rekonsiliasi",
    ],
    rows: rep.accounts.map((a) => [
      a.bankAccountName,
      a.accountCode,
      a.bookBalance,
      a.statementBalance,
      a.difference,
      a.unmatchedStatementCount,
      a.unmatchedStatementAmount,
      a.unreconciledTransactionCount,
      a.unreconciledTransactionAmount,
    ]),
  };
}

export interface PostdatedChequeRow {
  id: string;
  date: string;
  bankAccountId: string;
  bankAccountName: string;
  type: string;
  direction: "IN" | "OUT";
  amount: string;
  memo: string;
  ref: string | null;
  journalNumber: string;
  reconciled: boolean;
  daysUntilDue: number;
}

export interface PostdatedChequesReport {
  asOf: string;
  days: number;
  horizon: string;
  rows: PostdatedChequeRow[];
  totals: { count: number; amount: string };
}

export async function postdatedCheques(
  db: Queryable,
  companyId: string,
  asOfRaw?: string,
  daysRaw?: string,
  bankAccountId?: string,
): Promise<PostdatedChequesReport> {
  const asOf = optAsOf(asOfRaw);
  const days = daysRaw === undefined || daysRaw === "" ? 30 : Number(daysRaw);
  if (!Number.isInteger(days) || days < 0 || days > 3650) throw new LedgerError("Invalid days", 400);
  const upTo = new Date(Date.parse(`${asOf}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
  const params: unknown[] = [companyId, asOf, upTo];
  let where = "ct.company_id = $1 AND ct.status = 'POSTED' AND ct.date > $2 AND ct.date <= $3";
  const bankId = optUuid(bankAccountId, "bankAccountId");
  if (bankId) {
    params.push(bankId);
    where += ` AND ct.bank_account_id = $4`;
  }
  const r = await db.query<{
    id: string;
    date: string | Date;
    bank_account_id: string;
    bank_name: string;
    type: string;
    amount: string;
    memo: string;
    ref: string | null;
    reconciled_at: string | Date | null;
    journal_number: string;
  }>(
    `SELECT ct.id, ct.date, ct.bank_account_id, ba.name AS bank_name, ct.type,
            ct.amount, ct.memo, ct.ref, ct.reconciled_at, j.number AS journal_number
       FROM cash_transactions ct
       JOIN bank_accounts ba ON ba.id = ct.bank_account_id
       JOIN journals j ON j.id = ct.journal_id
      WHERE ${where}
      ORDER BY ct.date, ct.created_at, ct.id`,
    params,
  );
  let total = 0n;
  const rows: PostdatedChequeRow[] = r.rows.map((x) => {
    const amt = dec(x.amount);
    total += amt;
    const d = dateStr(x.date);
    return {
      id: x.id,
      date: d,
      bankAccountId: x.bank_account_id,
      bankAccountName: x.bank_name,
      type: x.type,
      direction: directionOf(x.type),
      amount: fmt(amt),
      memo: x.memo,
      ref: x.ref,
      journalNumber: x.journal_number,
      reconciled: x.reconciled_at !== null,
      daysUntilDue: dayDiff(asOf, d),
    };
  });
  return {
    asOf,
    days,
    horizon: upTo,
    rows,
    totals: { count: rows.length, amount: fmt(total) },
  };
}

export async function postdatedChequesCsv(
  db: Queryable,
  companyId: string,
  asOfRaw?: string,
  daysRaw?: string,
  bankAccountId?: string,
): Promise<Table> {
  const rep = await postdatedCheques(db, companyId, asOfRaw, daysRaw, bankAccountId);
  return {
    filename: `giro-mundur-${rep.asOf}-${rep.days}h.csv`,
    header: [
      "Tanggal Jatuh Tempo",
      "Bank",
      "Jenis",
      "Arah",
      "Jumlah",
      "Memo",
      "Referensi",
      "No Jurnal",
      "Status Rekonsiliasi",
      "Hari Menuju Jatuh Tempo",
    ],
    rows: rep.rows.map((r) => [
      r.date,
      r.bankAccountName,
      r.type,
      r.direction,
      r.amount,
      r.memo,
      r.ref ?? "",
      r.journalNumber,
      r.reconciled ? "RECONCILED" : "UNRECONCILED",
      r.daysUntilDue,
    ]),
  };
}

export interface BankTransactionStatusRow {
  id: string;
  date: string;
  bankAccountId: string;
  bankAccountName: string;
  type: string;
  direction: "IN" | "OUT";
  amount: string;
  memo: string;
  ref: string | null;
  journalNumber: string;
  reconciled: boolean;
  reconciledAt: string | null;
  statementDate: string | null;
  toBankAccountName: string | null;
}

export interface UnmatchedStatementRow {
  id: string;
  date: string;
  bankAccountName: string;
  description: string;
  reference: string;
  amount: string;
}

export interface BankTransactionStatusReport {
  from: string;
  to: string;
  status: "ALL" | "RECONCILED" | "UNRECONCILED";
  rows: BankTransactionStatusRow[];
  unmatchedStatementLines: UnmatchedStatementRow[];
  totals: {
    transactionCount: number;
    reconciledCount: number;
    unreconciledCount: number;
    reconciledAmount: string;
    unreconciledAmount: string;
    unmatchedStatementCount: number;
    unmatchedStatementAmount: string;
  };
}

export async function bankTransactionStatus(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  bankAccountId?: string,
  statusRaw?: string,
): Promise<BankTransactionStatusReport> {
  const { from, to } = requireRange(fromRaw, toRaw);
  const statusFilter = parseStatusFilter(statusRaw);
  const params: unknown[] = [companyId, from, to];
  let where = "ct.company_id = $1 AND ct.status = 'POSTED' AND ct.date BETWEEN $2 AND $3";
  const bankId = optUuid(bankAccountId, "bankAccountId");
  if (bankId) {
    params.push(bankId);
    where += ` AND ct.bank_account_id = $4`;
  }
  const r = await db.query<{
    id: string;
    date: string | Date;
    bank_account_id: string;
    bank_name: string;
    type: string;
    amount: string;
    memo: string;
    ref: string | null;
    journal_number: string;
    reconciled_at: string | Date | null;
    statement_date: string | Date | null;
    to_bank_name: string | null;
  }>(
    `SELECT ct.id, ct.date, ct.bank_account_id, ba.name AS bank_name, ct.type,
            ct.amount, ct.memo, ct.ref, j.number AS journal_number, ct.reconciled_at,
            (SELECT MIN(b.date) FROM bank_statement_lines b
              WHERE b.company_id = ct.company_id AND b.matched_transaction_id = ct.id) AS statement_date,
            tb.name AS to_bank_name
       FROM cash_transactions ct
       JOIN bank_accounts ba ON ba.id = ct.bank_account_id
       JOIN journals j ON j.id = ct.journal_id
       LEFT JOIN bank_accounts tb ON tb.id = ct.to_bank_account_id
      WHERE ${where}
      ORDER BY ct.date, ct.created_at, ct.id`,
    params,
  );
  let reconciledCount = 0;
  let unreconciledCount = 0;
  let recAmt = 0n;
  let unrecAmt = 0n;
  const rows: BankTransactionStatusRow[] = [];
  for (const x of r.rows) {
    const amt = dec(x.amount);
    const reconciled = x.reconciled_at !== null;
    if (reconciled) {
      reconciledCount++;
      recAmt += amt;
    } else {
      unreconciledCount++;
      unrecAmt += amt;
    }
    if (statusFilter === "RECONCILED" && !reconciled) continue;
    if (statusFilter === "UNRECONCILED" && reconciled) continue;
    rows.push({
      id: x.id,
      date: dateStr(x.date),
      bankAccountId: x.bank_account_id,
      bankAccountName: x.bank_name,
      type: x.type,
      direction: directionOf(x.type),
      amount: fmt(amt),
      memo: x.memo,
      ref: x.ref,
      journalNumber: x.journal_number,
      reconciled,
      reconciledAt: x.reconciled_at ? new Date(x.reconciled_at).toISOString() : null,
      statementDate: x.statement_date ? dateStr(x.statement_date) : null,
      toBankAccountName: x.to_bank_name,
    });
  }
  const stmtParams: unknown[] = [companyId, from, to];
  let stmtWhere = "bsl.company_id = $1 AND bsl.status = 'UNMATCHED' AND bsl.date BETWEEN $2 AND $3";
  if (bankId) {
    stmtParams.push(bankId);
    stmtWhere += ` AND bsl.bank_account_id = $4`;
  }
  const unmatched = await db.query<{
    id: string;
    date: string | Date;
    bank_name: string;
    description: string;
    reference: string;
    amount: string;
  }>(
    `SELECT bsl.id, bsl.date, ba.name AS bank_name, bsl.description, bsl.reference, bsl.amount
       FROM bank_statement_lines bsl
       JOIN bank_accounts ba ON ba.id = bsl.bank_account_id
      WHERE ${stmtWhere}
      ORDER BY bsl.date, bsl.created_at, bsl.id`,
    stmtParams,
  );
  let unmatchedAmt = 0n;
  const unmatchedStatementLines: UnmatchedStatementRow[] = unmatched.rows.map((u) => {
    const amt = dec(u.amount);
    unmatchedAmt += amt;
    return {
      id: u.id,
      date: dateStr(u.date),
      bankAccountName: u.bank_name,
      description: u.description,
      reference: u.reference,
      amount: fmt(amt),
    };
  });
  return {
    from,
    to,
    status: statusFilter,
    rows,
    unmatchedStatementLines,
    totals: {
      transactionCount: reconciledCount + unreconciledCount,
      reconciledCount,
      unreconciledCount,
      reconciledAmount: fmt(recAmt),
      unreconciledAmount: fmt(unrecAmt),
      unmatchedStatementCount: unmatchedStatementLines.length,
      unmatchedStatementAmount: fmt(unmatchedAmt),
    },
  };
}

export async function bankTransactionStatusCsv(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  bankAccountId?: string,
  statusRaw?: string,
): Promise<Table> {
  const rep = await bankTransactionStatus(db, companyId, fromRaw, toRaw, bankAccountId, statusRaw);
  return {
    filename: `status-transaksi-bank-${rep.from}-${rep.to}.csv`,
    header: [
      "Tanggal",
      "Bank",
      "Jenis",
      "Arah",
      "Jumlah",
      "Memo",
      "Referensi",
      "No Jurnal",
      "Status",
      "Tgl Rekonsiliasi",
      "Tgl Rekening Koran",
      "Bank Tujuan",
    ],
    rows: rep.rows.map((r) => [
      r.date,
      r.bankAccountName,
      r.type,
      r.direction,
      r.amount,
      r.memo,
      r.ref ?? "",
      r.journalNumber,
      r.reconciled ? "RECONCILED" : "UNRECONCILED",
      r.reconciledAt ?? "",
      r.statementDate ?? "",
      r.toBankAccountName ?? "",
    ]),
  };
}

export interface CashSummaryRow {
  bankAccountId: string;
  bankAccountName: string;
  kind: string;
  direction: "IN" | "OUT";
  count: number;
  amount: string;
}

export interface CashSummaryReport {
  from: string;
  to: string;
  kind: CashKindFilter;
  rows: CashSummaryRow[];
  totals: { count: number; amount: string };
}

export async function cashSummaryByBank(
  db: Queryable,
  companyId: string,
  kindRaw?: string,
  fromRaw?: string,
  toRaw?: string,
  bankAccountId?: string,
): Promise<CashSummaryReport> {
  const kind = parseKind(kindRaw);
  const { from, to } = requireRange(fromRaw, toRaw);
  const params: unknown[] = [companyId, from, to];
  const bankId = optUuid(bankAccountId, "bankAccountId");
  const bf = bankFilterSql("ba.id", params, bankId);
  const r = await db.query<{
    bank_account_id: string;
    bank_account_name: string;
    kind: string;
    direction: "IN" | "OUT";
    count: number;
    amount: string;
  }>(
    `SELECT ba.id AS bank_account_id, ba.name AS bank_account_name, 'RECEIPT' AS kind, 'IN' AS direction,
            COUNT(*)::int AS count, COALESCE(SUM(ct.amount),0) AS amount
       FROM cash_transactions ct
       JOIN bank_accounts ba ON ba.id = ct.bank_account_id
      WHERE ct.company_id = $1 AND ct.status = 'POSTED' AND ct.type = 'RECEIPT'
        AND ct.date BETWEEN $2 AND $3${bf}
      GROUP BY ba.id, ba.name
     UNION ALL
     SELECT ba.id, ba.name, 'PAYMENT', 'OUT', COUNT(*)::int, COALESCE(SUM(ct.amount),0)
       FROM cash_transactions ct
       JOIN bank_accounts ba ON ba.id = ct.bank_account_id
      WHERE ct.company_id = $1 AND ct.status = 'POSTED' AND ct.type = 'PAYMENT'
        AND ct.date BETWEEN $2 AND $3${bf}
      GROUP BY ba.id, ba.name
     UNION ALL
     SELECT ba.id, ba.name, 'TRANSFER', 'OUT', COUNT(*)::int, COALESCE(SUM(ct.amount),0)
       FROM cash_transactions ct
       JOIN bank_accounts ba ON ba.id = ct.bank_account_id
      WHERE ct.company_id = $1 AND ct.status = 'POSTED' AND ct.type = 'TRANSFER'
        AND ct.date BETWEEN $2 AND $3${bf}
      GROUP BY ba.id, ba.name
     UNION ALL
     SELECT ba.id, ba.name, 'TRANSFER_IN', 'IN', COUNT(*)::int, COALESCE(SUM(ct.amount),0)
       FROM cash_transactions ct
       JOIN bank_accounts ba ON ba.id = ct.to_bank_account_id
      WHERE ct.company_id = $1 AND ct.status = 'POSTED' AND ct.type = 'TRANSFER'
        AND ct.date BETWEEN $2 AND $3${bf}
      GROUP BY ba.id, ba.name
     ORDER BY bank_account_name, kind`,
    params,
  );
  const rows: CashSummaryRow[] = [];
  let totalCount = 0;
  let totalAmount = 0n;
  for (const x of r.rows) {
    if (kind !== "ALL" && x.kind !== kind) continue;
    const amt = dec(x.amount);
    totalCount += x.count;
    totalAmount += amt;
    rows.push({
      bankAccountId: x.bank_account_id,
      bankAccountName: x.bank_account_name,
      kind: x.kind,
      direction: x.direction,
      count: x.count,
      amount: fmt(amt),
    });
  }
  return {
    from,
    to,
    kind,
    rows,
    totals: { count: totalCount, amount: fmt(totalAmount) },
  };
}

export async function cashSummaryByBankCsv(
  db: Queryable,
  companyId: string,
  kindRaw?: string,
  fromRaw?: string,
  toRaw?: string,
  bankAccountId?: string,
): Promise<Table> {
  const rep = await cashSummaryByBank(db, companyId, kindRaw, fromRaw, toRaw, bankAccountId);
  return {
    filename: `ringkasan-pembayaran-penerimaan-${rep.from}-${rep.to}.csv`,
    header: ["Bank", "Jenis", "Arah", "Jumlah Transaksi", "Nilai"],
    rows: rep.rows.map((r) => [r.bankAccountName, r.kind, r.direction, r.count, r.amount]),
  };
}

export interface CashActivityRow {
  id: string;
  date: string;
  bankAccountId: string;
  bankAccountName: string;
  type: string;
  direction: "IN" | "OUT";
  amount: string;
  memo: string;
  ref: string | null;
  contraAccountCode: string | null;
  contraAccountName: string | null;
  toBankAccountName: string | null;
  journalNumber: string;
  reconciled: boolean;
  reconciledAt: string | null;
  statementDate: string | null;
}

export interface CashActivityReport {
  from: string;
  to: string;
  kind: CashKindFilter;
  rows: CashActivityRow[];
  totals: {
    receiptCount: number;
    receiptAmount: string;
    paymentCount: number;
    paymentAmount: string;
    transferCount: number;
    transferAmount: string;
  };
}

export async function cashActivityDetail(
  db: Queryable,
  companyId: string,
  kindRaw?: string,
  fromRaw?: string,
  toRaw?: string,
  bankAccountId?: string,
): Promise<CashActivityReport> {
  const kind = parseKind(kindRaw);
  const { from, to } = requireRange(fromRaw, toRaw);
  const params: unknown[] = [companyId, from, to];
  let where = "ct.company_id = $1 AND ct.status = 'POSTED' AND ct.date BETWEEN $2 AND $3";
  const bankId = optUuid(bankAccountId, "bankAccountId");
  if (bankId) {
    params.push(bankId);
    where += ` AND (ct.bank_account_id = $4 OR ct.to_bank_account_id = $4)`;
  }
  const r = await db.query<{
    id: string;
    date: string | Date;
    bank_account_id: string;
    bank_name: string;
    type: string;
    amount: string;
    memo: string;
    ref: string | null;
    contra_code: string | null;
    contra_name: string | null;
    to_bank_name: string | null;
    journal_number: string;
    reconciled_at: string | Date | null;
    statement_date: string | Date | null;
  }>(
    `SELECT ct.id, ct.date, ct.bank_account_id, ba.name AS bank_name, ct.type,
            ct.amount, ct.memo, ct.ref,
            ca.code AS contra_code, ca.name AS contra_name,
            tb.name AS to_bank_name, j.number AS journal_number, ct.reconciled_at,
            (SELECT MIN(b.date) FROM bank_statement_lines b
              WHERE b.company_id = ct.company_id AND b.matched_transaction_id = ct.id) AS statement_date
       FROM cash_transactions ct
       JOIN bank_accounts ba ON ba.id = ct.bank_account_id
       JOIN journals j ON j.id = ct.journal_id
       LEFT JOIN accounts ca ON ca.id = ct.contra_account_id
       LEFT JOIN bank_accounts tb ON tb.id = ct.to_bank_account_id
      WHERE ${where}
      ORDER BY ct.date, ct.created_at, ct.id`,
    params,
  );
  let receiptCount = 0;
  let receiptAmount = 0n;
  let paymentCount = 0;
  let paymentAmount = 0n;
  let transferCount = 0;
  let transferAmount = 0n;
  const rows: CashActivityRow[] = [];
  for (const x of r.rows) {
    if (kind === "RECEIPT" && x.type !== "RECEIPT") continue;
    if (kind === "PAYMENT" && x.type !== "PAYMENT") continue;
    if ((kind === "TRANSFER" || kind === "TRANSFER_IN") && x.type !== "TRANSFER") continue;
    const amt = dec(x.amount);
    if (x.type === "RECEIPT") {
      receiptCount++;
      receiptAmount += amt;
    } else if (x.type === "PAYMENT") {
      paymentCount++;
      paymentAmount += amt;
    } else {
      transferCount++;
      transferAmount += amt;
    }
    rows.push({
      id: x.id,
      date: dateStr(x.date),
      bankAccountId: x.bank_account_id,
      bankAccountName: x.bank_name,
      type: x.type,
      direction: directionOf(x.type),
      amount: fmt(amt),
      memo: x.memo,
      ref: x.ref,
      contraAccountCode: x.contra_code,
      contraAccountName: x.contra_name,
      toBankAccountName: x.to_bank_name,
      journalNumber: x.journal_number,
      reconciled: x.reconciled_at !== null,
      reconciledAt: x.reconciled_at ? new Date(x.reconciled_at).toISOString() : null,
      statementDate: x.statement_date ? dateStr(x.statement_date) : null,
    });
  }
  return {
    from,
    to,
    kind,
    rows,
    totals: {
      receiptCount,
      receiptAmount: fmt(receiptAmount),
      paymentCount,
      paymentAmount: fmt(paymentAmount),
      transferCount,
      transferAmount: fmt(transferAmount),
    },
  };
}

export async function cashActivityDetailCsv(
  db: Queryable,
  companyId: string,
  kindRaw?: string,
  fromRaw?: string,
  toRaw?: string,
  bankAccountId?: string,
): Promise<Table> {
  const rep = await cashActivityDetail(db, companyId, kindRaw, fromRaw, toRaw, bankAccountId);
  return {
    filename: `rincian-pembayaran-penerimaan-${rep.from}-${rep.to}.csv`,
    header: [
      "Tanggal",
      "Bank",
      "Jenis",
      "Arah",
      "Jumlah",
      "Memo",
      "Referensi",
      "Kode Akun Lawan",
      "Akun Lawan",
      "Bank Tujuan",
      "No Jurnal",
      "Status",
      "Tgl Rekening Koran",
    ],
    rows: rep.rows.map((r) => [
      r.date,
      r.bankAccountName,
      r.type,
      r.direction,
      r.amount,
      r.memo,
      r.ref ?? "",
      r.contraAccountCode ?? "",
      r.contraAccountName ?? "",
      r.toBankAccountName ?? "",
      r.journalNumber,
      r.reconciled ? "RECONCILED" : "UNRECONCILED",
      r.statementDate ?? "",
    ]),
  };
}

// ------------------------------------------------------------------ persediaan

interface ItemRow {
  id: string;
  code: string;
  name: string;
  unit: string;
  cost_method: string;
}

async function loadItem(db: Queryable, companyId: string, itemId: string): Promise<ItemRow> {
  const r = await db.query<ItemRow>(
    `SELECT id, code, name, unit, cost_method FROM items WHERE company_id = $1 AND id = $2`,
    [companyId, itemId],
  );
  if (!r.rows.length) throw new LedgerError("Item not found", 404);
  return r.rows[0];
}

async function assertWarehouse(db: Queryable, companyId: string, warehouseId: string): Promise<void> {
  const r = await db.query<{ id: string }>(
    `SELECT id FROM warehouses WHERE company_id = $1 AND id = $2`,
    [companyId, warehouseId],
  );
  if (!r.rows.length) throw new LedgerError("Warehouse not found", 404);
}

export interface StockCardRow {
  date: string;
  warehouseName: string;
  type: string;
  qty: string;
  signedQty: string;
  unitCost: string;
  amount: string;
  runningQty: string;
  runningValue: string;
  refType: string | null;
  refId: string | null;
  journalNumber: string;
  memo: string;
}

export interface StockCardReport {
  itemId: string;
  itemCode: string;
  itemName: string;
  unit: string;
  costMethod: string;
  from: string;
  to: string;
  openingQty: string;
  openingValue: string;
  inQty: string;
  inValue: string;
  outQty: string;
  outValue: string;
  adjustmentQty: string;
  adjustmentValue: string;
  closingQty: string;
  closingValue: string;
  rows: StockCardRow[];
}

export async function stockCard(
  db: Queryable,
  companyId: string,
  itemIdRaw: string | undefined,
  fromRaw?: string,
  toRaw?: string,
  warehouseIdRaw?: string,
): Promise<StockCardReport> {
  const itemId = optUuid(itemIdRaw, "itemId");
  if (!itemId) throw new LedgerError("itemId required", 400);
  const item = await loadItem(db, companyId, itemId);
  const { from, to } = requireRange(fromRaw, toRaw);
  const warehouseId = optUuid(warehouseIdRaw, "warehouseId");
  if (warehouseId) await assertWarehouse(db, companyId, warehouseId);
  const params: unknown[] = [companyId, itemId, to];
  let where = "im.company_id = $1 AND im.item_id = $2 AND im.date <= $3";
  if (warehouseId) {
    params.push(warehouseId);
    where += ` AND im.warehouse_id = $4`;
  }
  const r = await db.query<{
    date: string | Date;
    warehouse_name: string;
    type: string;
    qty: string;
    unit_cost: string;
    amount: string;
    ref_type: string | null;
    ref_id: string | null;
    journal_number: string | null;
    memo: string;
  }>(
    `SELECT im.date, w.name AS warehouse_name, im.type, im.qty, im.unit_cost, im.amount,
            im.ref_type, im.ref_id, j.number AS journal_number, im.memo
       FROM item_movements im
       JOIN warehouses w ON w.id = im.warehouse_id AND w.company_id = im.company_id
       LEFT JOIN journals j ON j.id = im.journal_id
      WHERE ${where}
      ORDER BY im.date, im.created_at, im.id`,
    params,
  );
  let openQty = 0n;
  let openVal = 0n;
  let runQty = 0n;
  let runVal = 0n;
  let inQty = 0n;
  let inVal = 0n;
  let outQty = 0n;
  let outVal = 0n;
  let adjQty = 0n;
  let adjVal = 0n;
  const rows: StockCardRow[] = [];
  for (const x of r.rows) {
    const d = dateStr(x.date);
    const q = dec(x.qty);
    const amt = dec(x.amount);
    const sq = signedQty(x.type, q);
    const sa = signedAmount(x.type, amt);
    if (d < from) {
      openQty += sq;
      openVal += sa;
      continue;
    }
    runQty += sq;
    runVal += sa;
    if (x.type === "IN") {
      inQty += q;
      inVal += amt;
    } else if (x.type === "OUT") {
      outQty += q;
      outVal += amt;
    } else {
      adjQty += sq;
      adjVal += sa;
    }
    rows.push({
      date: d,
      warehouseName: x.warehouse_name,
      type: x.type,
      qty: fmt(q),
      signedQty: fmt(sq),
      unitCost: fmt(dec(x.unit_cost)),
      amount: fmt(amt),
      runningQty: fmt(openQty + runQty),
      runningValue: fmt(openVal + runVal),
      refType: x.ref_type,
      refId: x.ref_id,
      journalNumber: x.journal_number ?? "",
      memo: x.memo,
    });
  }
  return {
    itemId: item.id,
    itemCode: item.code,
    itemName: item.name,
    unit: item.unit,
    costMethod: item.cost_method,
    from,
    to,
    openingQty: fmt(openQty),
    openingValue: fmt(openVal),
    inQty: fmt(inQty),
    inValue: fmt(inVal),
    outQty: fmt(outQty),
    outValue: fmt(outVal),
    adjustmentQty: fmt(adjQty),
    adjustmentValue: fmt(adjVal),
    closingQty: fmt(openQty + runQty),
    closingValue: fmt(openVal + runVal),
    rows,
  };
}

export async function stockCardCsv(
  db: Queryable,
  companyId: string,
  itemIdRaw: string | undefined,
  fromRaw?: string,
  toRaw?: string,
  warehouseIdRaw?: string,
): Promise<Table> {
  const rep = await stockCard(db, companyId, itemIdRaw, fromRaw, toRaw, warehouseIdRaw);
  return {
    filename: `kartu-stok-${rep.itemCode}-${rep.from}-${rep.to}.csv`,
    header: [
      "Tanggal",
      "Gudang",
      "Jenis",
      "Qty",
      "Qty Bertanda",
      "Harga Satuan",
      "Nilai",
      "Saldo Qty",
      "Saldo Nilai",
      "Ref Type",
      "No Jurnal",
      "Memo",
    ],
    rows: rep.rows.map((r) => [
      r.date,
      r.warehouseName,
      r.type,
      r.qty,
      r.signedQty,
      r.unitCost,
      r.amount,
      r.runningQty,
      r.runningValue,
      r.refType ?? "",
      r.journalNumber,
      r.memo,
    ]),
  };
}

export interface InventoryValueRow {
  itemId: string;
  code: string;
  name: string;
  unit: string;
  costMethod: string;
  openingQty: string;
  openingValue: string;
  inQty: string;
  inValue: string;
  outQty: string;
  outValue: string;
  adjustmentQty: string;
  adjustmentValue: string;
  closingQty: string;
  closingValue: string;
  averageCost: string;
}

export interface InventoryValueReport {
  from: string;
  to: string;
  rows: InventoryValueRow[];
  totals: {
    openingQty: string;
    openingValue: string;
    inQty: string;
    inValue: string;
    outQty: string;
    outValue: string;
    adjustmentQty: string;
    adjustmentValue: string;
    closingQty: string;
    closingValue: string;
  };
}

export async function inventoryValue(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  itemIdRaw?: string,
  warehouseIdRaw?: string,
): Promise<InventoryValueReport> {
  const { from, to } = requireRange(fromRaw, toRaw);
  const itemId = optUuid(itemIdRaw, "itemId");
  const warehouseId = optUuid(warehouseIdRaw, "warehouseId");
  if (itemId) await loadItem(db, companyId, itemId);
  if (warehouseId) await assertWarehouse(db, companyId, warehouseId);
  const params: unknown[] = [companyId, itemId, from, to];
  let whCond = "";
  if (warehouseId) {
    params.push(warehouseId);
    whCond = ` AND im.warehouse_id = $5`;
  }
  const r = await db.query<{
    item_id: string;
    code: string;
    name: string;
    unit: string;
    cost_method: string;
    opening_qty: string;
    opening_value: string;
    in_qty: string;
    in_value: string;
    out_qty: string;
    out_value: string;
    adj_qty: string;
    adj_value: string;
  }>(
    `SELECT i.id AS item_id, i.code, i.name, i.unit, i.cost_method,
            COALESCE(SUM(CASE WHEN im.date < $3 THEN (CASE WHEN im.type = 'OUT' THEN -im.qty ELSE im.qty END) ELSE 0 END),0) AS opening_qty,
            COALESCE(SUM(CASE WHEN im.date < $3 THEN (CASE WHEN im.type = 'OUT' THEN -im.amount ELSE im.amount END) ELSE 0 END),0) AS opening_value,
            COALESCE(SUM(CASE WHEN im.type = 'IN' AND im.date BETWEEN $3 AND $4 THEN im.qty ELSE 0 END),0) AS in_qty,
            COALESCE(SUM(CASE WHEN im.type = 'IN' AND im.date BETWEEN $3 AND $4 THEN im.amount ELSE 0 END),0) AS in_value,
            COALESCE(SUM(CASE WHEN im.type = 'OUT' AND im.date BETWEEN $3 AND $4 THEN im.qty ELSE 0 END),0) AS out_qty,
            COALESCE(SUM(CASE WHEN im.type = 'OUT' AND im.date BETWEEN $3 AND $4 THEN im.amount ELSE 0 END),0) AS out_value,
            COALESCE(SUM(CASE WHEN im.type = 'ADJUSTMENT' AND im.date BETWEEN $3 AND $4 THEN im.qty ELSE 0 END),0) AS adj_qty,
            COALESCE(SUM(CASE WHEN im.type = 'ADJUSTMENT' AND im.date BETWEEN $3 AND $4 THEN im.amount ELSE 0 END),0) AS adj_value
       FROM items i
       LEFT JOIN item_movements im
         ON im.item_id = i.id AND im.company_id = i.company_id AND im.date <= $4${whCond}
      WHERE i.company_id = $1 AND ($2::uuid IS NULL OR i.id = $2)
      GROUP BY i.id, i.code, i.name, i.unit, i.cost_method
      ORDER BY i.code`,
    params,
  );
  const rows: InventoryValueRow[] = [];
  let opQty = 0n;
  let opVal = 0n;
  let inQ = 0n;
  let inV = 0n;
  let outQ = 0n;
  let outV = 0n;
  let adjQ = 0n;
  let adjV = 0n;
  let clQ = 0n;
  let clV = 0n;
  for (const x of r.rows) {
    const oq = dec(x.opening_qty);
    const ov = dec(x.opening_value);
    const iq = dec(x.in_qty);
    const iv = dec(x.in_value);
    const uq = dec(x.out_qty);
    const uv = dec(x.out_value);
    const aq = dec(x.adj_qty);
    const av = dec(x.adj_value);
    const cq = oq + iq - uq + aq;
    const cv = ov + iv - uv + av;
    if (
      oq === 0n &&
      ov === 0n &&
      iq === 0n &&
      iv === 0n &&
      uq === 0n &&
      uv === 0n &&
      aq === 0n &&
      av === 0n &&
      cq === 0n &&
      cv === 0n
    ) {
      continue;
    }
    opQty += oq;
    opVal += ov;
    inQ += iq;
    inV += iv;
    outQ += uq;
    outV += uv;
    adjQ += aq;
    adjV += av;
    clQ += cq;
    clV += cv;
    rows.push({
      itemId: x.item_id,
      code: x.code,
      name: x.name,
      unit: x.unit,
      costMethod: x.cost_method,
      openingQty: fmt(oq),
      openingValue: fmt(ov),
      inQty: fmt(iq),
      inValue: fmt(iv),
      outQty: fmt(uq),
      outValue: fmt(uv),
      adjustmentQty: fmt(aq),
      adjustmentValue: fmt(av),
      closingQty: fmt(cq),
      closingValue: fmt(cv),
      averageCost: ratio4(cv, cq),
    });
  }
  return {
    from,
    to,
    rows,
    totals: {
      openingQty: fmt(opQty),
      openingValue: fmt(opVal),
      inQty: fmt(inQ),
      inValue: fmt(inV),
      outQty: fmt(outQ),
      outValue: fmt(outV),
      adjustmentQty: fmt(adjQ),
      adjustmentValue: fmt(adjV),
      closingQty: fmt(clQ),
      closingValue: fmt(clV),
    },
  };
}

export async function inventoryValueCsv(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  itemIdRaw?: string,
  warehouseIdRaw?: string,
): Promise<Table> {
  const rep = await inventoryValue(db, companyId, fromRaw, toRaw, itemIdRaw, warehouseIdRaw);
  return {
    filename: `nilai-persediaan-${rep.from}-${rep.to}.csv`,
    header: [
      "Kode",
      "Nama Barang",
      "Satuan",
      "Metode",
      "Saldo Awal Qty",
      "Saldo Awal Nilai",
      "Masuk Qty",
      "Masuk Nilai",
      "Keluar Qty",
      "Keluar Nilai",
      "Penyesuaian Qty",
      "Penyesuaian Nilai",
      "Saldo Akhir Qty",
      "Saldo Akhir Nilai",
      "Harga Rata-rata",
    ],
    rows: rep.rows.map((r) => [
      r.code,
      r.name,
      r.unit,
      r.costMethod,
      r.openingQty,
      r.openingValue,
      r.inQty,
      r.inValue,
      r.outQty,
      r.outValue,
      r.adjustmentQty,
      r.adjustmentValue,
      r.closingQty,
      r.closingValue,
      r.averageCost,
    ]),
  };
}

export interface InventoryValueDetailRow {
  id: string;
  date: string;
  itemCode: string;
  itemName: string;
  unit: string;
  warehouseName: string;
  type: string;
  qty: string;
  unitCost: string;
  amount: string;
  journalNumber: string;
  refType: string | null;
  memo: string;
}

export interface InventoryValueDetailReport {
  from: string;
  to: string;
  rows: InventoryValueDetailRow[];
  totals: {
    inQty: string;
    inValue: string;
    outQty: string;
    outValue: string;
    adjustmentQty: string;
    adjustmentValue: string;
  };
}

export async function inventoryValueDetail(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  itemIdRaw?: string,
  warehouseIdRaw?: string,
): Promise<InventoryValueDetailReport> {
  const { from, to } = requireRange(fromRaw, toRaw);
  const itemId = optUuid(itemIdRaw, "itemId");
  const warehouseId = optUuid(warehouseIdRaw, "warehouseId");
  if (itemId) await loadItem(db, companyId, itemId);
  if (warehouseId) await assertWarehouse(db, companyId, warehouseId);
  const params: unknown[] = [companyId, from, to];
  let where = "im.company_id = $1 AND im.date BETWEEN $2 AND $3";
  if (itemId) {
    params.push(itemId);
    where += ` AND im.item_id = $${params.length}`;
  }
  if (warehouseId) {
    params.push(warehouseId);
    where += ` AND im.warehouse_id = $${params.length}`;
  }
  const r = await db.query<{
    id: string;
    date: string | Date;
    item_code: string;
    item_name: string;
    unit: string;
    warehouse_name: string;
    type: string;
    qty: string;
    unit_cost: string;
    amount: string;
    journal_number: string | null;
    ref_type: string | null;
    memo: string;
  }>(
    `SELECT im.id, im.date, i.code AS item_code, i.name AS item_name, i.unit,
            w.name AS warehouse_name, im.type, im.qty, im.unit_cost, im.amount,
            j.number AS journal_number, im.ref_type, im.memo
       FROM item_movements im
       JOIN items i ON i.id = im.item_id AND i.company_id = im.company_id
       JOIN warehouses w ON w.id = im.warehouse_id AND w.company_id = im.company_id
       LEFT JOIN journals j ON j.id = im.journal_id
      WHERE ${where}
      ORDER BY i.code, im.date, im.created_at, im.id`,
    params,
  );
  let inQ = 0n;
  let inV = 0n;
  let outQ = 0n;
  let outV = 0n;
  let adjQ = 0n;
  let adjV = 0n;
  const rows: InventoryValueDetailRow[] = r.rows.map((x) => {
    const q = dec(x.qty);
    const amt = dec(x.amount);
    if (x.type === "IN") {
      inQ += q;
      inV += amt;
    } else if (x.type === "OUT") {
      outQ += q;
      outV += amt;
    } else {
      adjQ += q;
      adjV += amt;
    }
    return {
      id: x.id,
      date: dateStr(x.date),
      itemCode: x.item_code,
      itemName: x.item_name,
      unit: x.unit,
      warehouseName: x.warehouse_name,
      type: x.type,
      qty: fmt(q),
      unitCost: fmt(dec(x.unit_cost)),
      amount: fmt(amt),
      journalNumber: x.journal_number ?? "",
      refType: x.ref_type,
      memo: x.memo,
    };
  });
  return {
    from,
    to,
    rows,
    totals: {
      inQty: fmt(inQ),
      inValue: fmt(inV),
      outQty: fmt(outQ),
      outValue: fmt(outV),
      adjustmentQty: fmt(adjQ),
      adjustmentValue: fmt(adjV),
    },
  };
}

export async function inventoryValueDetailCsv(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  itemIdRaw?: string,
  warehouseIdRaw?: string,
): Promise<Table> {
  const rep = await inventoryValueDetail(db, companyId, fromRaw, toRaw, itemIdRaw, warehouseIdRaw);
  return {
    filename: `rincian-nilai-persediaan-${rep.from}-${rep.to}.csv`,
    header: [
      "Tanggal",
      "Kode",
      "Nama Barang",
      "Satuan",
      "Gudang",
      "Jenis",
      "Qty",
      "Harga Satuan",
      "Nilai",
      "No Jurnal",
      "Ref Type",
      "Memo",
    ],
    rows: rep.rows.map((r) => [
      r.date,
      r.itemCode,
      r.itemName,
      r.unit,
      r.warehouseName,
      r.type,
      r.qty,
      r.unitCost,
      r.amount,
      r.journalNumber,
      r.refType ?? "",
      r.memo,
    ]),
  };
}

interface AgingLayer {
  itemId: string;
  itemCode: string;
  itemName: string;
  unit: string;
  costMethod: string;
  warehouseId: string;
  warehouseName: string;
  layerDate: string;
  refType: string | null;
  qty: bigint;
  unitCost: bigint;
  value: bigint;
  ageDays: number;
  bucket: AgeBucket;
}

async function collectAgingLayers(
  db: Queryable,
  companyId: string,
  asOfRaw?: string,
  itemIdRaw?: string,
  warehouseIdRaw?: string,
  bucketRaw?: string,
): Promise<{ asOf: string; layers: AgingLayer[] }> {
  const asOf = optAsOf(asOfRaw);
  const itemId = optUuid(itemIdRaw, "itemId");
  const warehouseId = optUuid(warehouseIdRaw, "warehouseId");
  const agingCfg = await inventoryAgingConfig(db, companyId);
  const bucketFilter = parseBucket(bucketRaw, agingCfg.keys);
  if (itemId) await loadItem(db, companyId, itemId);
  if (warehouseId) await assertWarehouse(db, companyId, warehouseId);
  const params: unknown[] = [companyId, asOf];
  let where = "im.company_id = $1 AND im.date <= $2";
  if (itemId) {
    params.push(itemId);
    where += ` AND im.item_id = $${params.length}`;
  }
  if (warehouseId) {
    params.push(warehouseId);
    where += ` AND im.warehouse_id = $${params.length}`;
  }
  const combos = await db.query<{
    item_id: string;
    code: string;
    name: string;
    unit: string;
    cost_method: string;
    warehouse_id: string;
    warehouse_name: string;
  }>(
    `SELECT i.id AS item_id, i.code, i.name, i.unit, i.cost_method,
            w.id AS warehouse_id, w.name AS warehouse_name
       FROM item_movements im
       JOIN items i ON i.id = im.item_id AND i.company_id = im.company_id
       JOIN warehouses w ON w.id = im.warehouse_id AND w.company_id = im.company_id
      WHERE ${where}
      GROUP BY i.id, i.code, i.name, i.unit, i.cost_method, w.id, w.name
      ORDER BY i.code, w.name`,
    params,
  );
  const layers: AgingLayer[] = [];
  // ponytail: replayFifo per item-gudang (N+1); ganti ke window SQL kalau item > 500.
  for (const c of combos.rows) {
    const res = await replayFifo(db, companyId, c.item_id, c.warehouse_id, 0n, asOf);
    for (const l of res.layers) {
      if (l.qty <= 0n) continue;
      const ageDays = Math.max(0, dayDiff(l.date, asOf));
      const bucket = ageBucket(ageDays, agingCfg.days);
      if (bucketFilter && bucket !== bucketFilter) continue;
      layers.push({
        itemId: c.item_id,
        itemCode: c.code,
        itemName: c.name,
        unit: c.unit,
        costMethod: c.cost_method,
        warehouseId: c.warehouse_id,
        warehouseName: c.warehouse_name,
        layerDate: l.date,
        refType: l.refType,
        qty: l.qty,
        unitCost: l.unitCost,
        value: l.value,
        ageDays,
        bucket,
      });
    }
  }
  return { asOf, layers };
}

export interface InventoryAgingRow {
  itemId: string;
  itemCode: string;
  itemName: string;
  unit: string;
  costMethod: string;
  warehouseId: string;
  warehouseName: string;
  buckets: Record<AgeBucket, { qty: string; value: string }>;
  totalQty: string;
  totalValue: string;
  oldestDate: string | null;
  oldestAgeDays: number | null;
}

function emptyBuckets(keys: string[]): Record<AgeBucket, { qty: bigint; value: bigint }> {
  const out: Record<AgeBucket, { qty: bigint; value: bigint }> = {};
  for (const k of keys) out[k] = { qty: 0n, value: 0n };
  return out;
}

export interface InventoryAgingReport {
  asOf: string;
  bucketKeys: string[];
  rows: InventoryAgingRow[];
  totals: {
    buckets: Record<AgeBucket, { qty: string; value: string }>;
    qty: string;
    value: string;
  };
}

export async function inventoryAging(
  db: Queryable,
  companyId: string,
  asOfRaw?: string,
  itemIdRaw?: string,
  warehouseIdRaw?: string,
  bucketRaw?: string,
): Promise<InventoryAgingReport> {
  const { asOf, layers } = await collectAgingLayers(
    db,
    companyId,
    asOfRaw,
    itemIdRaw,
    warehouseIdRaw,
    bucketRaw,
  );
  const bucketKeys = (await inventoryAgingConfig(db, companyId)).keys;
  const map = new Map<
    string,
    {
      base: AgingLayer;
      buckets: Record<AgeBucket, { qty: bigint; value: bigint }>;
      totalQty: bigint;
      totalValue: bigint;
      oldestDate: string | null;
      oldestAgeDays: number | null;
    }
  >();
  for (const l of layers) {
    const key = `${l.itemId}|${l.warehouseId}`;
    let entry = map.get(key);
    if (!entry) {
      entry = {
        base: l,
        buckets: emptyBuckets(bucketKeys),
        totalQty: 0n,
        totalValue: 0n,
        oldestDate: null,
        oldestAgeDays: null,
      };
      map.set(key, entry);
    }
    entry.buckets[l.bucket].qty += l.qty;
    entry.buckets[l.bucket].value += l.value;
    entry.totalQty += l.qty;
    entry.totalValue += l.value;
    if (entry.oldestDate === null || l.layerDate < entry.oldestDate) {
      entry.oldestDate = l.layerDate;
      entry.oldestAgeDays = l.ageDays;
    }
  }
  const totBuckets = emptyBuckets(bucketKeys);
  let totQty = 0n;
  let totVal = 0n;
  const rows: InventoryAgingRow[] = [];
  const entries = [...map.values()].sort((a, b) =>
    a.base.itemCode === b.base.itemCode
      ? a.base.warehouseName.localeCompare(b.base.warehouseName)
      : a.base.itemCode.localeCompare(b.base.itemCode),
  );
  for (const e of entries) {
    const buckets = {} as Record<AgeBucket, { qty: string; value: string }>;
    for (const k of bucketKeys) {
      buckets[k] = { qty: fmt(e.buckets[k].qty), value: fmt(e.buckets[k].value) };
      totBuckets[k].qty += e.buckets[k].qty;
      totBuckets[k].value += e.buckets[k].value;
    }
    totQty += e.totalQty;
    totVal += e.totalValue;
    rows.push({
      itemId: e.base.itemId,
      itemCode: e.base.itemCode,
      itemName: e.base.itemName,
      unit: e.base.unit,
      costMethod: e.base.costMethod,
      warehouseId: e.base.warehouseId,
      warehouseName: e.base.warehouseName,
      buckets,
      totalQty: fmt(e.totalQty),
      totalValue: fmt(e.totalValue),
      oldestDate: e.oldestDate,
      oldestAgeDays: e.oldestAgeDays,
    });
  }
  const totBucketsOut = {} as Record<AgeBucket, { qty: string; value: string }>;
  for (const k of bucketKeys) {
    totBucketsOut[k] = { qty: fmt(totBuckets[k].qty), value: fmt(totBuckets[k].value) };
  }
  return {
    asOf,
    bucketKeys,
    rows,
    totals: { buckets: totBucketsOut, qty: fmt(totQty), value: fmt(totVal) },
  };
}

export async function inventoryAgingCsv(
  db: Queryable,
  companyId: string,
  asOfRaw?: string,
  itemIdRaw?: string,
  warehouseIdRaw?: string,
  bucketRaw?: string,
): Promise<Table> {
  const rep = await inventoryAging(db, companyId, asOfRaw, itemIdRaw, warehouseIdRaw, bucketRaw);
  const header = ["Kode", "Nama Barang", "Satuan", "Gudang"];
  for (const k of rep.bucketKeys) {
    header.push(`Qty ${k}`, `Nilai ${k}`);
  }
  header.push("Total Qty", "Total Nilai", "Tanggal Tertua", "Umur Tertua (Hari)");
  return {
    filename: `umur-persediaan-${rep.asOf}.csv`,
    header,
    rows: rep.rows.map((r) => {
      const row: Cell[] = [r.itemCode, r.itemName, r.unit, r.warehouseName];
      for (const k of rep.bucketKeys) {
        row.push(r.buckets[k].qty, r.buckets[k].value);
      }
      row.push(r.totalQty, r.totalValue, r.oldestDate ?? "", r.oldestAgeDays ?? "");
      return row;
    }),
  };
}

export interface InventoryAgingDetailRow {
  itemId: string;
  itemCode: string;
  itemName: string;
  warehouseId: string;
  warehouseName: string;
  layerDate: string;
  ageDays: number;
  bucket: AgeBucket;
  qty: string;
  unitCost: string;
  value: string;
  refType: string | null;
}

export interface InventoryAgingDetailReport {
  asOf: string;
  rows: InventoryAgingDetailRow[];
  totals: { qty: string; value: string };
}

export async function inventoryAgingDetail(
  db: Queryable,
  companyId: string,
  asOfRaw?: string,
  itemIdRaw?: string,
  warehouseIdRaw?: string,
  bucketRaw?: string,
): Promise<InventoryAgingDetailReport> {
  const { asOf, layers } = await collectAgingLayers(
    db,
    companyId,
    asOfRaw,
    itemIdRaw,
    warehouseIdRaw,
    bucketRaw,
  );
  let totQty = 0n;
  let totVal = 0n;
  for (const l of layers) {
    totQty += l.qty;
    totVal += l.value;
  }
  return {
    asOf,
    rows: layers.map((l) => ({
      itemId: l.itemId,
      itemCode: l.itemCode,
      itemName: l.itemName,
      warehouseId: l.warehouseId,
      warehouseName: l.warehouseName,
      layerDate: l.layerDate,
      ageDays: l.ageDays,
      bucket: l.bucket,
      qty: fmt(l.qty),
      unitCost: fmt(l.unitCost),
      value: fmt(l.value),
      refType: l.refType,
    })),
    totals: { qty: fmt(totQty), value: fmt(totVal) },
  };
}

export async function inventoryAgingDetailCsv(
  db: Queryable,
  companyId: string,
  asOfRaw?: string,
  itemIdRaw?: string,
  warehouseIdRaw?: string,
  bucketRaw?: string,
): Promise<Table> {
  const rep = await inventoryAgingDetail(
    db,
    companyId,
    asOfRaw,
    itemIdRaw,
    warehouseIdRaw,
    bucketRaw,
  );
  return {
    filename: `rincian-umur-persediaan-${rep.asOf}.csv`,
    header: [
      "Kode",
      "Nama Barang",
      "Gudang",
      "Tanggal Lapisan",
      "Umur (Hari)",
      "Kelompok Umur",
      "Qty",
      "Harga Satuan",
      "Nilai",
      "Ref Type",
    ],
    rows: rep.rows.map((r) => [
      r.itemCode,
      r.itemName,
      r.warehouseName,
      r.layerDate,
      r.ageDays,
      r.bucket,
      r.qty,
      r.unitCost,
      r.value,
      r.refType ?? "",
    ]),
  };
}

export interface StockAvailabilityRow {
  itemId: string;
  itemCode: string;
  itemName: string;
  unit: string;
  stockQty: string;
  committedQty: string;
  availableQty: string;
}

export interface StockAvailabilityReport {
  asOf: string;
  rows: StockAvailabilityRow[];
  totals: { stockQty: string; committedQty: string; availableQty: string };
}

export async function stockAvailability(
  db: Queryable,
  companyId: string,
  asOfRaw?: string,
  itemIdRaw?: string,
  warehouseIdRaw?: string,
): Promise<StockAvailabilityReport> {
  const asOf = optAsOf(asOfRaw);
  const itemId = optUuid(itemIdRaw, "itemId");
  const warehouseId = optUuid(warehouseIdRaw, "warehouseId");
  if (itemId) await loadItem(db, companyId, itemId);
  if (warehouseId) await assertWarehouse(db, companyId, warehouseId);
  const params: unknown[] = [companyId, asOf];
  let whCond = "";
  if (warehouseId) {
    params.push(warehouseId);
    whCond = ` AND im.warehouse_id = $${params.length}`;
  }
  let itemCond = "TRUE";
  if (itemId) {
    params.push(itemId);
    itemCond = `i.id = $${params.length}`;
  }
  const r = await db.query<{
    item_id: string;
    code: string;
    name: string;
    unit: string;
    stock_qty: string;
    committed_qty: string;
  }>(
    `SELECT i.id AS item_id, i.code, i.name, i.unit,
            COALESCE((SELECT SUM(CASE WHEN im.type = 'OUT' THEN -im.qty ELSE im.qty END)
                        FROM item_movements im
                       WHERE im.company_id = i.company_id AND im.item_id = i.id
                         AND im.date <= $2${whCond}),0) AS stock_qty,
            COALESCE((SELECT SUM(GREATEST(sol.qty - COALESCE((
                        SELECT SUM(dl.qty)
                          FROM delivery_lines dl
                          JOIN deliveries d ON d.id = dl.delivery_id
                         WHERE d.status = 'POSTED' AND d.company_id = sol.company_id
                           AND dl.so_line_id = sol.id
                      ),0),0))
                       FROM sales_order_lines sol
                       JOIN sales_orders so ON so.id = sol.so_id
                      WHERE sol.company_id = i.company_id AND sol.item_id = i.id
                        AND so.status IN ('DRAFT','CONFIRMED')
                        AND so.date <= $2
                        AND NOT EXISTS (SELECT 1 FROM sales_invoices si
                                          WHERE si.company_id = so.company_id
                                            AND si.so_id = so.id
                                            AND si.status IN ('POSTED','PAID'))),0) AS committed_qty
       FROM items i
      WHERE i.company_id = $1 AND ${itemCond}
      ORDER BY i.code`,
    params,
  );
  let totStock = 0n;
  let totCommit = 0n;
  const rows: StockAvailabilityRow[] = [];
  for (const x of r.rows) {
    const s = dec(x.stock_qty);
    const c = dec(x.committed_qty);
    if (!itemId && s === 0n && c === 0n) continue;
    totStock += s;
    totCommit += c;
    rows.push({
      itemId: x.item_id,
      itemCode: x.code,
      itemName: x.name,
      unit: x.unit,
      stockQty: fmt(s),
      committedQty: fmt(c),
      availableQty: fmt(s - c),
    });
  }
  return {
    asOf,
    rows,
    totals: {
      stockQty: fmt(totStock),
      committedQty: fmt(totCommit),
      availableQty: fmt(totStock - totCommit),
    },
  };
}

export async function stockAvailabilityCsv(
  db: Queryable,
  companyId: string,
  asOfRaw?: string,
  itemIdRaw?: string,
  warehouseIdRaw?: string,
): Promise<Table> {
  const rep = await stockAvailability(db, companyId, asOfRaw, itemIdRaw, warehouseIdRaw);
  return {
    filename: `ketersediaan-stok-${rep.asOf}.csv`,
    header: ["Kode", "Nama Barang", "Satuan", "Stok", "Terkomitmen", "Tersedia"],
    rows: rep.rows.map((r) => [
      r.itemCode,
      r.itemName,
      r.unit,
      r.stockQty,
      r.committedQty,
      r.availableQty,
    ]),
  };
}
