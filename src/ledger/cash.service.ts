import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, postJournal } from "../ledger.js";

export type CashType = "RECEIPT" | "PAYMENT" | "TRANSFER";

interface BankRow {
  id: string;
  account_id: string;
  name: string;
  kind: string;
}

async function getBank(db: Queryable, companyId: string, id: string): Promise<BankRow> {
  const r = await db.query<BankRow>(
    `SELECT id, account_id, name, kind FROM bank_accounts WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  const row = r.rows[0];
  if (!row) throw new LedgerError("Bank account not found", 404);
  return row;
}

async function resolveContra(
  db: Queryable,
  companyId: string,
  contraAccountId?: string,
  contraAccountCode?: string,
): Promise<string> {
  if (contraAccountId) {
    const r = await db.query(`SELECT 1 FROM accounts WHERE id = $1 AND company_id = $2`, [contraAccountId, companyId]);
    if (!r.rows.length) throw new LedgerError("Contra account not found", 404);
    return contraAccountId;
  }
  if (contraAccountCode) {
    const r = await db.query<{ id: string }>(
      `SELECT id FROM accounts WHERE company_id = $1 AND code = $2`,
      [companyId, contraAccountCode],
    );
    if (!r.rows.length) throw new LedgerError(`Contra account code not found: ${contraAccountCode}`, 404);
    return r.rows[0].id;
  }
  throw new LedgerError("contraAccountId or contraAccountCode required", 400);
}

function positiveAmount(amount: string | number | undefined): bigint {
  if (amount === undefined || amount === null || amount === "") throw new LedgerError("amount required", 400);
  const a = dec(amount);
  if (a <= 0n) throw new LedgerError("amount must be greater than 0", 400);
  return a;
}

async function insertTx(
  db: Queryable,
  input: {
    companyId: string;
    bankAccountId: string;
    type: CashType;
    date: string;
    amount: string;
    contraAccountId?: string | null;
    toBankAccountId?: string | null;
    memo?: string;
    ref?: string | null;
    journalId: string;
  },
): Promise<string> {
  const id = randomUUID();
  await db.query(
    `INSERT INTO cash_transactions
       (id, company_id, bank_account_id, type, date, amount, contra_account_id, to_bank_account_id, memo, ref, journal_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      id,
      input.companyId,
      input.bankAccountId,
      input.type,
      input.date,
      input.amount,
      input.contraAccountId ?? null,
      input.toBankAccountId ?? null,
      input.memo ?? "",
      input.ref ?? null,
      input.journalId,
    ],
  );
  return id;
}

export async function createReceipt(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    bankAccountId: string;
    date: string;
    amount: string;
    contraAccountId?: string;
    contraAccountCode?: string;
    memo?: string;
    ref?: string;
  },
) {
  if (!body?.bankAccountId || !body?.date) throw new LedgerError("bankAccountId and date required", 400);
  const bank = await getBank(db, ctx.companyId, body.bankAccountId);
  const contra = await resolveContra(db, ctx.companyId, body.contraAccountId, body.contraAccountCode);
  const amount = positiveAmount(body.amount);
  const amt = fmt(amount);

  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date: body.date,
    memo: body.memo ?? "Penerimaan kas/bank",
    source: "CR",
    userId: ctx.userId,
    lines: [
      { accountId: bank.account_id, debit: amt },
      { accountId: contra, credit: amt },
    ],
  });
  const id = await insertTx(db, {
    companyId: ctx.companyId,
    bankAccountId: bank.id,
    type: "RECEIPT",
    date: body.date,
    amount: amt,
    contraAccountId: contra,
    memo: body.memo,
    ref: body.ref,
    journalId: journal.id,
  });
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "POST", entity: "cash_receipt", entityId: id, detail: { journal: journal.number } });
  return { id, type: "RECEIPT", amount: amt, journalId: journal.id, journalNumber: journal.number };
}

export async function createPayment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    bankAccountId: string;
    date: string;
    amount: string;
    contraAccountId?: string;
    contraAccountCode?: string;
    memo?: string;
    ref?: string;
  },
) {
  if (!body?.bankAccountId || !body?.date) throw new LedgerError("bankAccountId and date required", 400);
  const bank = await getBank(db, ctx.companyId, body.bankAccountId);
  const contra = await resolveContra(db, ctx.companyId, body.contraAccountId, body.contraAccountCode);
  const amount = positiveAmount(body.amount);
  const amt = fmt(amount);

  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date: body.date,
    memo: body.memo ?? "Pengeluaran kas/bank",
    source: "CP",
    userId: ctx.userId,
    lines: [
      { accountId: contra, debit: amt },
      { accountId: bank.account_id, credit: amt },
    ],
  });
  const id = await insertTx(db, {
    companyId: ctx.companyId,
    bankAccountId: bank.id,
    type: "PAYMENT",
    date: body.date,
    amount: amt,
    contraAccountId: contra,
    memo: body.memo,
    ref: body.ref,
    journalId: journal.id,
  });
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "POST", entity: "cash_payment", entityId: id, detail: { journal: journal.number } });
  return { id, type: "PAYMENT", amount: amt, journalId: journal.id, journalNumber: journal.number };
}

export async function createTransfer(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    fromBankAccountId: string;
    toBankAccountId: string;
    date: string;
    amount: string;
    memo?: string;
  },
) {
  if (!body?.fromBankAccountId || !body?.toBankAccountId || !body?.date) {
    throw new LedgerError("fromBankAccountId, toBankAccountId and date required", 400);
  }
  if (body.fromBankAccountId === body.toBankAccountId) {
    throw new LedgerError("Cannot transfer to the same account", 400);
  }
  const from = await getBank(db, ctx.companyId, body.fromBankAccountId);
  const to = await getBank(db, ctx.companyId, body.toBankAccountId);
  const amount = positiveAmount(body.amount);
  const amt = fmt(amount);

  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date: body.date,
    memo: body.memo ?? "Transfer kas/bank",
    source: "CT",
    userId: ctx.userId,
    lines: [
      { accountId: to.account_id, debit: amt },
      { accountId: from.account_id, credit: amt },
    ],
  });
  const id = await insertTx(db, {
    companyId: ctx.companyId,
    bankAccountId: from.id,
    type: "TRANSFER",
    date: body.date,
    amount: amt,
    toBankAccountId: to.id,
    memo: body.memo,
    journalId: journal.id,
  });
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "POST", entity: "cash_transfer", entityId: id, detail: { journal: journal.number } });
  return { id, type: "TRANSFER", amount: amt, journalId: journal.id, journalNumber: journal.number };
}

export async function voidTransaction(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const r = await db.query<{ id: string; journal_id: string; status: string }>(
    `SELECT id, journal_id, status FROM cash_transactions WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const tx = r.rows[0];
  if (!tx) throw new LedgerError("Transaction not found", 404);
  if (tx.status === "VOID") throw new LedgerError("Transaction already void", 400);

  const lines = await db.query<{ account_id: string; debit: string; credit: string }>(
    `SELECT account_id, debit, credit FROM journal_lines WHERE journal_id = $1`,
    [tx.journal_id],
  );
  const rev = await postJournal(db, {
    companyId: ctx.companyId,
    date: new Date().toISOString().slice(0, 10),
    memo: `Reversal of cash transaction ${id}`,
    source: "JV",
    userId: ctx.userId,
    lines: lines.rows.map((l) => ({ accountId: l.account_id, debit: l.credit, credit: l.debit })),
  });
  await db.query(
    `UPDATE cash_transactions SET status = 'VOID' WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "VOID", entity: "cash_transaction", entityId: id, detail: { reversal: rev.number } });
  return { id, status: "VOID", reversalNumber: rev.number };
}

export async function listTransactions(
  db: Queryable,
  companyId: string,
  q: { bankAccountId?: string; type?: string; from?: string; to?: string; page?: string; limit?: string },
) {
  const page = Math.max(1, Number(q.page) || 1);
  const limit = Math.min(500, Math.max(1, Number(q.limit) || 50));
  const where: string[] = ["ct.company_id = $1"];
  const params: unknown[] = [companyId];
  if (q.bankAccountId) { params.push(q.bankAccountId); where.push(`ct.bank_account_id = $${params.length}`); }
  if (q.type) { params.push(q.type); where.push(`ct.type = $${params.length}`); }
  if (q.from) { params.push(q.from); where.push(`ct.date >= $${params.length}`); }
  if (q.to) { params.push(q.to); where.push(`ct.date <= $${params.length}`); }
  const cond = where.join(" AND ");

  const total = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM cash_transactions ct WHERE ${cond}`,
    params,
  );
  const rows = await db.query(
    `SELECT ct.id, ct.bank_account_id, ct.type, ct.date, ct.amount,
            ct.contra_account_id, ct.to_bank_account_id, ct.memo, ct.ref,
            ct.status, ct.reconciled_at, ct.created_at,
            ba.name AS bank_account_name, j.number AS journal_number,
            ca.code AS contra_code, ca.name AS contra_name,
            tb.name AS to_bank_account_name
       FROM cash_transactions ct
       JOIN bank_accounts ba ON ba.id = ct.bank_account_id
       JOIN journals j ON j.id = ct.journal_id
       LEFT JOIN accounts ca ON ca.id = ct.contra_account_id
       LEFT JOIN bank_accounts tb ON tb.id = ct.to_bank_account_id
      WHERE ${cond}
      ORDER BY ct.date DESC, ct.created_at DESC
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, (page - 1) * limit],
  );
  return { data: rows.rows, page, limit, total: total.rows[0]?.n ?? 0 };
}

async function bookBalance(db: Queryable, companyId: string, accountId: string, upto?: string): Promise<bigint> {
  const params: unknown[] = [companyId, accountId];
  let sql = `SELECT COALESCE(SUM(jl.debit),0) AS d, COALESCE(SUM(jl.credit),0) AS c
               FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
              WHERE jl.company_id = $1 AND jl.account_id = $2`;
  if (upto) { params.push(upto); sql += ` AND j.date <= $${params.length}`; }
  const r = await db.query<{ d: string; c: string }>(sql, params);
  return dec(r.rows[0].d) - dec(r.rows[0].c);
}

export async function listBankAccounts(db: Queryable, companyId: string) {
  const r = await db.query<{
    id: string; name: string; account_id: string; kind: string; account_number: string | null; is_active: boolean; code: string;
  }>(
    `SELECT ba.id, ba.name, ba.account_id, ba.kind, ba.account_number, ba.is_active, a.code
       FROM bank_accounts ba JOIN accounts a ON a.id = ba.account_id
      WHERE ba.company_id = $1 ORDER BY ba.kind, ba.name`,
    [companyId],
  );
  const data = [];
  for (const row of r.rows) {
    const bal = await bookBalance(db, companyId, row.account_id);
    data.push({ ...row, balance: fmt(bal) });
  }
  return { data };
}

export async function createBankAccount(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { name: string; accountId: string; kind: "CASH" | "BANK"; accountNumber?: string },
) {
  if (!body?.name || !body?.accountId || !body?.kind) throw new LedgerError("name, accountId, kind required", 400);
  if (body.kind !== "CASH" && body.kind !== "BANK") throw new LedgerError("kind must be CASH or BANK", 400);
  const acc = await db.query(`SELECT 1 FROM accounts WHERE id = $1 AND company_id = $2`, [body.accountId, ctx.companyId]);
  if (!acc.rows.length) throw new LedgerError("Account not found", 404);
  const dup = await db.query(`SELECT 1 FROM bank_accounts WHERE company_id = $1 AND name = $2`, [ctx.companyId, body.name]);
  if (dup.rows.length) throw new LedgerError("Bank account name exists", 409);
  const id = randomUUID();
  await db.query(
    `INSERT INTO bank_accounts (id, company_id, name, account_id, kind, account_number)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [id, ctx.companyId, body.name, body.accountId, body.kind, body.accountNumber ?? null],
  );
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "CREATE", entity: "bank_account", entityId: id, detail: { name: body.name } });
  return { id, name: body.name, accountId: body.accountId, kind: body.kind, accountNumber: body.accountNumber ?? null };
}

export async function updateBankAccount(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { name?: string; accountNumber?: string | null; isActive?: boolean },
) {
  const cur = await db.query<{ name: string; account_number: string | null; is_active: boolean }>(
    `SELECT name, account_number, is_active FROM bank_accounts WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const row = cur.rows[0];
  if (!row) throw new LedgerError("Bank account not found", 404);
  const name = body.name ?? row.name;
  if (body.name && body.name !== row.name) {
    const dup = await db.query(`SELECT 1 FROM bank_accounts WHERE company_id = $1 AND name = $2 AND id <> $3`, [ctx.companyId, name, id]);
    if (dup.rows.length) throw new LedgerError("Bank account name exists", 409);
  }
  const accountNumber = body.accountNumber === undefined ? row.account_number : body.accountNumber;
  const isActive = body.isActive === undefined ? row.is_active : body.isActive;
  await db.query(
    `UPDATE bank_accounts SET name = $1, account_number = $2, is_active = $3 WHERE id = $4 AND company_id = $5`,
    [name, accountNumber, isActive, id, ctx.companyId],
  );
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "UPDATE", entity: "bank_account", entityId: id, detail: { name, isActive } });
  return { id, name, accountNumber, isActive };
}

export async function reconcile(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { bankAccountId: string; statementDate: string; statementBalance: string },
) {
  if (!body?.bankAccountId || !body?.statementDate) throw new LedgerError("bankAccountId and statementDate required", 400);
  if (body.statementBalance === undefined || body.statementBalance === null || body.statementBalance === "") {
    throw new LedgerError("statementBalance required", 400);
  }
  const bank = await getBank(db, ctx.companyId, body.bankAccountId);
  const statement = dec(body.statementBalance);
  const book = await bookBalance(db, ctx.companyId, bank.account_id, body.statementDate);
  const difference = statement - book;

  const id = randomUUID();
  await db.query(
    `INSERT INTO bank_reconciliations
       (id, company_id, bank_account_id, statement_date, statement_balance, book_balance, difference, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [id, ctx.companyId, bank.id, body.statementDate, fmt(statement), fmt(book), fmt(difference), ctx.userId],
  );
  await db.query(
    `UPDATE cash_transactions SET reconciled_at = now()
      WHERE company_id = $1 AND bank_account_id = $2 AND status = 'POSTED'
        AND date <= $3 AND reconciled_at IS NULL`,
    [ctx.companyId, bank.id, body.statementDate],
  );
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "RECONCILE", entity: "bank_reconciliation", entityId: id, detail: { difference: fmt(difference) } });
  return {
    id,
    bankAccountId: bank.id,
    statementDate: body.statementDate,
    statementBalance: fmt(statement),
    bookBalance: fmt(book),
    difference: fmt(difference),
  };
}

export async function listReconciliations(db: Queryable, companyId: string, bankAccountId?: string) {
  const params: unknown[] = [companyId];
  let sql = `SELECT br.id, br.bank_account_id, ba.name AS bank_account_name, br.statement_date,
                    br.statement_balance, br.book_balance, br.difference, br.created_at
               FROM bank_reconciliations br JOIN bank_accounts ba ON ba.id = br.bank_account_id
              WHERE br.company_id = $1`;
  if (bankAccountId) { params.push(bankAccountId); sql += ` AND br.bank_account_id = $${params.length}`; }
  sql += ` ORDER BY br.statement_date DESC, br.created_at DESC`;
  const r = await db.query(sql, params);
  return { data: r.rows };
}


// ---------- F190: Impor Rekening Koran (mutasi bank) + pencocokan otomatis ----------

export interface BankStatementInput {
  date?: string; description?: string; amount?: string | number; debit?: string | number;
  credit?: string | number; balance?: string | number | null; ref?: string | null;
}

function normalizeStatementDate(raw: unknown): string {
  const s = String(raw ?? "").trim();
  let y: number; let m: number; let d: number;
  let match = s.match(/^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})/);
  if (match) { y = Number(match[1]); m = Number(match[2]); d = Number(match[3]); }
  else if ((match = s.match(/^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{4})$/))) {
    d = Number(match[1]); m = Number(match[2]); y = Number(match[3]);
  } else throw new LedgerError(`Invalid date: ${s}`, 400);
  if (m < 1 || m > 12 || d < 1 || d > 31) throw new LedgerError(`Invalid date: ${s}`, 400);
  const iso = `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const parsed = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== iso) throw new LedgerError(`Invalid date: ${s}`, 400);
  return iso;
}

function normalizeStatementAmount(raw: unknown): string {
  let s = String(raw ?? "").trim();
  if (!s) throw new LedgerError("amount required", 400);
  let negative = false;
  if (/^\(.*\)$/.test(s)) { negative = true; s = s.slice(1, -1); }
  s = s.replace(/\b(rp|idr)\b/gi, "").replace(/\s/g, "");
  if (s.startsWith("-")) { negative = true; s = s.slice(1); }
  const lastComma = s.lastIndexOf(",");
  const lastDot = s.lastIndexOf(".");
  if (lastComma >= 0 && lastDot >= 0) {
    if (lastComma > lastDot) s = s.replace(/\./g, "").replace(/,/g, ".");
    else s = s.replace(/,/g, "");
  } else if (lastComma >= 0) {
    s = /,\d{1,2}$/.test(s) ? s.replace(/,/g, ".") : s.replace(/,/g, "");
  }
  if (!/^\d+(\.\d{1,4})?$/.test(s)) throw new LedgerError(`Invalid amount: ${s}`, 400);
  return `${negative ? "-" : ""}${s}`;
}

function splitCsvLine(line: string, delim: string): string[] {
  const cells: string[] = [];
  let cur = ""; let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === delim) { cells.push(cur); cur = ""; }
    else cur += ch;
  }
  cells.push(cur);
  return cells.map((c) => c.trim());
}

export function parseBankStatementCsv(csv: string): BankStatementInput[] {
  const rawLines = String(csv ?? "").replace(/^\uFEFF/, "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (rawLines.length < 2) throw new LedgerError("CSV must contain a header and at least one row", 400);
  const first = rawLines[0];
  const counts: [string, number][] = [[",", (first.match(/,/g) || []).length], [";", (first.match(/;/g) || []).length], ["\t", (first.match(/\t/g) || []).length]];
  counts.sort((a, b) => b[1] - a[1]);
  const delim = counts[0][1] > 0 ? counts[0][0] : ",";
  const header = splitCsvLine(first, delim).map((h) => h.toLowerCase());
  const find = (re: RegExp) => header.findIndex((h) => re.test(h));
  const idxDate = find(/tanggal|date|tgl/);
  const idxDesc = find(/keterangan|description|memo|uraian|remark|narasi/);
  const idxAmount = find(/mutasi|amount|jumlah|nominal/);
  const idxDebit = find(/debit|debet/);
  const idxCredit = find(/kredit|credit/);
  const idxBalance = find(/saldo|balance/);
  const idxRef = find(/referensi|\bref\b|no\.? ?ref/);
  if (idxDate < 0) throw new LedgerError("CSV header missing date column (tanggal/date)", 400);
  if (idxAmount < 0 && idxDebit < 0 && idxCredit < 0) throw new LedgerError("CSV header missing amount column (mutasi/amount/debit/kredit)", 400);
  const rows: BankStatementInput[] = [];
  for (let i = 1; i < rawLines.length; i++) {
    const cells = splitCsvLine(rawLines[i], delim);
    try {
      const date = normalizeStatementDate(cells[idxDate]);
      let amountRaw: unknown;
      if (idxAmount >= 0 && cells[idxAmount] !== "" && cells[idxAmount] !== undefined) amountRaw = cells[idxAmount];
      else {
        const debit = idxDebit >= 0 && cells[idxDebit] ? normalizeStatementAmount(cells[idxDebit]) : "0";
        const credit = idxCredit >= 0 && cells[idxCredit] ? normalizeStatementAmount(cells[idxCredit]) : "0";
        amountRaw = fmt(dec(credit) - dec(debit));
      }
      rows.push({
        date,
        description: idxDesc >= 0 ? cells[idxDesc] ?? "" : "",
        amount: normalizeStatementAmount(amountRaw),
        balance: idxBalance >= 0 && cells[idxBalance] ? normalizeStatementAmount(cells[idxBalance]) : null,
        ref: idxRef >= 0 ? cells[idxRef] || null : null,
      });
    } catch (e) {
      throw new LedgerError(`Invalid CSV row ${i + 1}: ${(e as Error).message}`, 400);
    }
  }
  return rows;
}

async function findStatementMatch(
  db: Queryable, companyId: string, bankId: string, date: string, absAmount: string, positive: boolean, description: string,
): Promise<string | null> {
  const params: unknown[] = [companyId, date, absAmount, bankId];
  const bankCond = positive
    ? `((ct.bank_account_id = $4 AND ct.type = 'RECEIPT') OR (ct.type = 'TRANSFER' AND ct.to_bank_account_id = $4))`
    : `((ct.bank_account_id = $4 AND ct.type = 'PAYMENT') OR (ct.type = 'TRANSFER' AND ct.bank_account_id = $4))`;
  params.push(description ?? "");
  const r = await db.query<{ id: string }>(
    `SELECT ct.id FROM cash_transactions ct
      WHERE ct.company_id = $1 AND ct.status = 'POSTED' AND ct.reconciled_at IS NULL
        AND ct.date = $2 AND ct.amount = $3 AND ${bankCond}
        AND NOT EXISTS (SELECT 1 FROM bank_statements bs WHERE bs.matched_transaction_id = ct.id)
      ORDER BY (CASE
          WHEN ct.ref IS NOT NULL AND length(ct.ref) > 2 AND $5 ILIKE '%' || ct.ref || '%' THEN 0
          WHEN length(ct.memo) > 2 AND ($5 ILIKE '%' || ct.memo || '%' OR ct.memo ILIKE '%' || $5 || '%') THEN 0
          ELSE 1 END), ct.created_at, ct.id
      LIMIT 1`,
    params,
  );
  return r.rows[0]?.id ?? null;
}

async function applyStatementMatch(db: Queryable, companyId: string, statementId: string, transactionId: string) {
  await db.query(
    `UPDATE bank_statements SET status = 'MATCHED', matched_transaction_id = $3, matched_at = now()
      WHERE id = $1 AND company_id = $2 AND status = 'UNMATCHED'`,
    [statementId, companyId, transactionId],
  );
  await db.query(
    `UPDATE cash_transactions SET reconciled_at = now()
      WHERE id = $1 AND company_id = $2 AND status = 'POSTED' AND reconciled_at IS NULL`,
    [transactionId, companyId],
  );
}

export async function autoMatchBankStatements(
  db: Queryable, ctx: { companyId: string; userId: string }, bankAccountId?: string,
) {
  const params: unknown[] = [ctx.companyId];
  let sql = `SELECT id, bank_account_id, date, amount, description FROM bank_statements WHERE company_id = $1 AND status = 'UNMATCHED'`;
  if (bankAccountId) { await getBank(db, ctx.companyId, bankAccountId); params.push(bankAccountId); sql += ` AND bank_account_id = $${params.length}`; }
  sql += " ORDER BY date, created_at, id";
  const r = await db.query<{ id: string; bank_account_id: string; date: string | Date; amount: string; description: string }>(sql, params);
  const matched: string[] = [];
  for (const row of r.rows) {
    const signed = dec(row.amount);
    const positive = signed > 0n;
    const absAmount = fmt(positive ? signed : -signed);
    const date = row.date instanceof Date ? row.date.toISOString().slice(0, 10) : String(row.date).slice(0, 10);
    const txId = await findStatementMatch(db, ctx.companyId, row.bank_account_id, date, absAmount, positive, row.description ?? "");
    if (!txId) continue;
    await applyStatementMatch(db, ctx.companyId, row.id, txId);
    matched.push(row.id);
  }
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "AUTO_MATCH", entity: "bank_statement", entityId: bankAccountId ?? "ALL", detail: { matched: matched.length } });
  return { matched: matched.length, matchedIds: matched };
}

export async function importBankStatement(
  db: Queryable, ctx: { companyId: string; userId: string },
  body: { bankAccountId?: string; csv?: string; rows?: BankStatementInput[]; autoMatch?: boolean },
) {
  if (!body?.bankAccountId) throw new LedgerError("bankAccountId required", 400);
  const bank = await getBank(db, ctx.companyId, body.bankAccountId);
  let rows: BankStatementInput[];
  if (Array.isArray(body.rows) && body.rows.length) rows = body.rows;
  else if (typeof body.csv === "string" && body.csv.trim()) rows = parseBankStatementCsv(body.csv);
  else throw new LedgerError("csv or rows required", 400);

  const batch = randomUUID();
  let imported = 0; let duplicates = 0;
  for (let i = 0; i < rows.length; i++) {
    const input = rows[i];
    let date: string; let amount: string;
    try {
      date = normalizeStatementDate(input.date);
      if (input.amount !== undefined && input.amount !== null && String(input.amount).trim() !== "") {
        amount = normalizeStatementAmount(input.amount);
      } else {
        const debit = input.debit !== undefined && input.debit !== null && String(input.debit).trim() !== "" ? normalizeStatementAmount(input.debit) : "0";
        const credit = input.credit !== undefined && input.credit !== null && String(input.credit).trim() !== "" ? normalizeStatementAmount(input.credit) : "0";
        amount = fmt(dec(credit) - dec(debit));
        if (dec(amount) === 0n) throw new LedgerError("amount required", 400);
      }
    } catch (e) { throw new LedgerError(`Row ${i + 1}: ${(e as Error).message}`, 400); }
    if (dec(amount) === 0n) throw new LedgerError(`Row ${i + 1}: amount must not be zero`, 400);
    const description = String(input.description ?? "").trim();
    const balance = input.balance === undefined || input.balance === null || input.balance === "" ? null : normalizeStatementAmount(input.balance);
    const dup = await db.query(
      `SELECT 1 FROM bank_statements WHERE company_id = $1 AND bank_account_id = $2 AND date = $3 AND amount = $4 AND description = $5`,
      [ctx.companyId, bank.id, date, amount, description],
    );
    if (dup.rows.length) { duplicates++; continue; }
    await db.query(
      `INSERT INTO bank_statements (id, company_id, bank_account_id, date, description, amount, balance, ref, import_batch, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [randomUUID(), ctx.companyId, bank.id, date, description, amount, balance, input.ref ?? null, batch, ctx.userId],
    );
    imported++;
  }
  let matched = 0;
  if (body.autoMatch !== false) {
    matched = (await autoMatchBankStatements(db, ctx, bank.id)).matched;
  }
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "IMPORT", entity: "bank_statement", entityId: batch, detail: { imported, duplicates, matched } });
  const list = await listBankStatements(db, ctx.companyId, { bankAccountId: bank.id });
  return {
    batchId: batch, imported, duplicates, matched,
    unmatched: list.data.filter((x) => x.status === "UNMATCHED").length,
    data: list.data.filter((x) => x.bank_account_id === bank.id),
  };
}

export async function listBankStatements(
  db: Queryable, companyId: string, filter: { bankAccountId?: string; status?: string } = {},
) {
  const params: unknown[] = [companyId];
  let sql = `SELECT bs.id, bs.bank_account_id, bs.date, bs.description, bs.amount, bs.balance, bs.ref,
                    bs.status, bs.matched_transaction_id, bs.matched_at, bs.created_at,
                    ba.name AS bank_account_name,
                    ct.type AS matched_type, ct.memo AS matched_memo, j.number AS matched_journal_number
               FROM bank_statements bs
               JOIN bank_accounts ba ON ba.id = bs.bank_account_id
               LEFT JOIN cash_transactions ct ON ct.id = bs.matched_transaction_id
               LEFT JOIN journals j ON j.id = ct.journal_id
              WHERE bs.company_id = $1`;
  if (filter.bankAccountId) { params.push(filter.bankAccountId); sql += ` AND bs.bank_account_id = $${params.length}`; }
  if (filter.status) { params.push(filter.status); sql += ` AND bs.status = $${params.length}`; }
  sql += " ORDER BY bs.date DESC, bs.created_at DESC, bs.id";
  const r = await db.query(sql, params);
  return { data: r.rows };
}

export async function matchBankStatement(
  db: Queryable, ctx: { companyId: string; userId: string }, statementId: string, transactionId?: string,
) {
  if (!transactionId) throw new LedgerError("transactionId required", 400);
  const st = await db.query<{ id: string; bank_account_id: string; amount: string; status: string; date: string | Date }>(
    `SELECT id, bank_account_id, amount, status, date FROM bank_statements WHERE id = $1 AND company_id = $2`,
    [statementId, ctx.companyId],
  );
  const stmt = st.rows[0];
  if (!stmt) throw new LedgerError("Bank statement not found", 404);
  if (stmt.status !== "UNMATCHED") throw new LedgerError("Bank statement already matched", 400);
  const tx = await db.query<{ id: string; bank_account_id: string; to_bank_account_id: string | null; type: string; amount: string; reconciled_at: string | null }>(
    `SELECT id, bank_account_id, to_bank_account_id, type, amount, reconciled_at FROM cash_transactions
      WHERE id = $1 AND company_id = $2 AND status = 'POSTED'`,
    [transactionId, ctx.companyId],
  );
  const t = tx.rows[0];
  if (!t) throw new LedgerError("Cash transaction not found", 404);
  if (t.reconciled_at) throw new LedgerError("Transaction already reconciled", 400);
  const signed = dec(stmt.amount);
  const absAmount = fmt(signed > 0n ? signed : -signed);
  if (dec(t.amount) !== dec(absAmount)) throw new LedgerError("Amount does not match", 400);
  const positive = signed > 0n;
  const directionOk = positive
    ? ((t.bank_account_id === stmt.bank_account_id && t.type === "RECEIPT") || (t.type === "TRANSFER" && t.to_bank_account_id === stmt.bank_account_id))
    : ((t.bank_account_id === stmt.bank_account_id && t.type === "PAYMENT") || (t.type === "TRANSFER" && t.bank_account_id === stmt.bank_account_id));
  if (!directionOk) throw new LedgerError("Transaction does not match statement", 400);
  await applyStatementMatch(db, ctx.companyId, statementId, transactionId);
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "MATCH", entity: "bank_statement", entityId: statementId, detail: { transactionId } });
  return { id: statementId, status: "MATCHED", matchedTransactionId: transactionId };
}

export async function unmatchBankStatement(
  db: Queryable, ctx: { companyId: string; userId: string }, statementId: string,
) {
  const st = await db.query<{ id: string; status: string; matched_transaction_id: string | null }>(
    `SELECT id, status, matched_transaction_id FROM bank_statements WHERE id = $1 AND company_id = $2`,
    [statementId, ctx.companyId],
  );
  const stmt = st.rows[0];
  if (!stmt) throw new LedgerError("Bank statement not found", 404);
  if (stmt.status !== "MATCHED") throw new LedgerError("Bank statement not matched", 400);
  if (stmt.matched_transaction_id) {
    await db.query(`UPDATE cash_transactions SET reconciled_at = NULL WHERE id = $1 AND company_id = $2`, [stmt.matched_transaction_id, ctx.companyId]);
  }
  await db.query(
    `UPDATE bank_statements SET status = 'UNMATCHED', matched_transaction_id = NULL, matched_at = NULL WHERE id = $1 AND company_id = $2`,
    [statementId, ctx.companyId],
  );
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "UNMATCH", entity: "bank_statement", entityId: statementId, detail: { transactionId: stmt.matched_transaction_id } });
  return { id: statementId, status: "UNMATCHED" };
}
