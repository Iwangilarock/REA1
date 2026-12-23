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
