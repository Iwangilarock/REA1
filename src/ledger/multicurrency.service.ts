import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber, postJournal } from "../ledger.js";

const SCALE = 10000n;

function validDate(v: unknown, label: string): string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    throw new LedgerError(`${label} must be a valid date (YYYY-MM-DD)`, 400);
  }
  const [y, m, d] = v.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new LedgerError(`${label} must be a valid date (YYYY-MM-DD)`, 400);
  }
  return v;
}

function positive(v: unknown, label: string): bigint {
  if (v === undefined || v === null || v === "") throw new LedgerError(`${label} required`, 400);
  const n = dec(v as string | number);
  if (n <= 0n) throw new LedgerError(`${label} must be greater than 0`, 400);
  return n;
}

function mulFloor(a: bigint, b: bigint): bigint {
  const p = a * b;
  return p >= 0n ? p / SCALE : -((-p) / SCALE);
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

async function accountIdByCode(db: Queryable, companyId: string, code: string): Promise<string> {
  const r = await db.query<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND code = $2`,
    [companyId, code],
  );
  if (!r.rows.length) throw new LedgerError(`Account code not found: ${code}`, 404);
  return r.rows[0].id;
}

async function reverseJournal(
  db: Queryable,
  companyId: string,
  journalId: string,
  opts: { userId?: string | null; memo?: string; date?: string },
) {
  const lines = await db.query<{ account_id: string; debit: string; credit: string }>(
    `SELECT account_id, debit, credit FROM journal_lines WHERE journal_id = $1 AND company_id = $2`,
    [journalId, companyId],
  );
  if (!lines.rows.length) throw new LedgerError("Journal not found", 404);
  return postJournal(db, {
    companyId,
    date: opts.date ?? today(),
    memo: opts.memo ?? "Reversal",
    source: "JV",
    userId: opts.userId ?? null,
    lines: lines.rows.map((l) => ({ accountId: l.account_id, debit: l.credit, credit: l.debit })),
  });
}

// ------------------------------------------------------------- Currencies

export async function listCurrencies(db: Queryable) {
  const r = await db.query(`SELECT code, name, symbol FROM currencies ORDER BY code`);
  return { data: r.rows };
}

async function requireCurrency(db: Queryable, code: string): Promise<string> {
  const r = await db.query<{ code: string }>(`SELECT code FROM currencies WHERE code = $1`, [code]);
  if (!r.rows.length) throw new LedgerError("Currency not found", 404);
  return r.rows[0].code;
}

export async function upsertRate(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { currencyCode?: string; date?: string; rate?: string | number },
) {
  if (!body?.currencyCode) throw new LedgerError("currencyCode required", 400);
  const code = await requireCurrency(db, body.currencyCode);
  if (code === "IDR") throw new LedgerError("Base currency rate not allowed", 400);
  const date = validDate(body.date, "date");
  const rate = positive(body.rate, "rate");
  await db.query(
    `INSERT INTO fx_rates (id, company_id, currency_code, date, rate)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (company_id, currency_code, date) DO UPDATE SET rate = EXCLUDED.rate`,
    [randomUUID(), ctx.companyId, code, date, fmt(rate)],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPSERT",
    entity: "fx_rate",
    detail: { currency_code: code, date, rate: fmt(rate) },
  });
  return { currency_code: code, date, rate: fmt(rate) };
}

export async function listRates(db: Queryable, companyId: string, currencyCode?: string) {
  const params: unknown[] = [companyId];
  let sql = `SELECT currency_code, date::text AS date, rate FROM fx_rates WHERE company_id = $1`;
  if (currencyCode) {
    params.push(currencyCode);
    sql += ` AND currency_code = $${params.length}`;
  }
  sql += ` ORDER BY date DESC, currency_code`;
  const r = await db.query(sql, params);
  return { data: r.rows };
}

export async function latestRate(
  db: Queryable,
  companyId: string,
  currencyCode: string,
  date: string,
): Promise<bigint> {
  const r = await db.query<{ rate: string }>(
    `SELECT rate FROM fx_rates
      WHERE company_id = $1 AND currency_code = $2 AND date <= $3
      ORDER BY date DESC LIMIT 1`,
    [companyId, currencyCode, date],
  );
  if (!r.rows.length) {
    throw new LedgerError(`No exchange rate for ${currencyCode} on or before ${date}`, 400);
  }
  return dec(r.rows[0].rate);
}

// ------------------------------------------------------------ FX accounts

export async function createFxAccount(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { bankAccountId?: string; currencyCode?: string },
) {
  if (!body?.bankAccountId) throw new LedgerError("bankAccountId required", 400);
  if (!body?.currencyCode) throw new LedgerError("currencyCode required", 400);
  const bank = await db.query(
    `SELECT id FROM bank_accounts WHERE id = $1 AND company_id = $2`,
    [body.bankAccountId, ctx.companyId],
  );
  if (!bank.rows.length) throw new LedgerError("Bank account not found", 404);
  const code = await requireCurrency(db, body.currencyCode);
  if (code === "IDR") throw new LedgerError("Base currency not allowed", 400);
  const dup = await db.query(
    `SELECT 1 FROM fx_accounts WHERE company_id = $1 AND bank_account_id = $2`,
    [ctx.companyId, body.bankAccountId],
  );
  if (dup.rows.length) throw new LedgerError("Bank account already has currency", 400);
  const id = randomUUID();
  await db.query(
    `INSERT INTO fx_accounts (id, company_id, bank_account_id, currency_code)
     VALUES ($1,$2,$3,$4)`,
    [id, ctx.companyId, body.bankAccountId, code],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "fx_account",
    entityId: id,
    detail: { currency_code: code },
  });
  return { id, bank_account_id: body.bankAccountId, currency_code: code };
}

async function balanceOf(db: Queryable, companyId: string, fxAccountId: string): Promise<bigint> {
  const r = await db.query<{ qty: string; book: string }>(
    `SELECT
       COALESCE((SELECT SUM(CASE WHEN type = 'IN' THEN qty ELSE -qty END)
                   FROM fx_transactions
                  WHERE company_id = $1 AND fx_account_id = $2 AND status = 'POSTED'),0) AS qty,
       COALESCE((SELECT SUM(CASE WHEN t.type = 'IN' THEN t.amount ELSE -t.amount END)
                   FROM fx_transactions t
                  WHERE t.company_id = $1 AND t.fx_account_id = $2 AND t.status = 'POSTED'),0)
       + COALESCE((SELECT SUM(l.diff)
                     FROM fx_revaluation_lines l
                     JOIN fx_revaluations rv ON rv.id = l.revaluation_id
                    WHERE l.company_id = $1 AND l.fx_account_id = $2 AND rv.status = 'POSTED'),0) AS book`,
    [companyId, fxAccountId],
  );
  return dec(r.rows[0]?.qty ?? "0");
}

export async function listFxAccounts(db: Queryable, companyId: string) {
  const r = await db.query<{
    id: string; bank_account_id: string; bank_name: string; account_id: string; currency_code: string;
  }>(
    `SELECT fa.id, fa.bank_account_id, ba.name AS bank_name, ba.account_id, fa.currency_code
       FROM fx_accounts fa JOIN bank_accounts ba ON ba.id = fa.bank_account_id
      WHERE fa.company_id = $1 ORDER BY ba.name`,
    [companyId],
  );
  const data = [];
  for (const row of r.rows) {
    const agg = await db.query<{ qty: string; book: string }>(
      `SELECT
         COALESCE((SELECT SUM(CASE WHEN type = 'IN' THEN qty ELSE -qty END)
                     FROM fx_transactions
                    WHERE company_id = $1 AND fx_account_id = $2 AND status = 'POSTED'),0) AS qty,
         COALESCE((SELECT SUM(CASE WHEN type = 'IN' THEN amount ELSE -amount END)
                     FROM fx_transactions
                    WHERE company_id = $1 AND fx_account_id = $2 AND status = 'POSTED'),0)
         + COALESCE((SELECT SUM(l.diff)
                       FROM fx_revaluation_lines l
                       JOIN fx_revaluations rv ON rv.id = l.revaluation_id
                      WHERE l.company_id = $1 AND l.fx_account_id = $2 AND rv.status = 'POSTED'),0) AS book`,
      [companyId, row.id],
    );
    data.push({
      ...row,
      qty: fmt(dec(agg.rows[0]?.qty ?? "0")),
      book_value: fmt(dec(agg.rows[0]?.book ?? "0")),
    });
  }
  return { data };
}

// -------------------------------------------------------- FX transactions

async function resolveCounter(
  db: Queryable,
  companyId: string,
  accountId?: string,
  accountCode?: string,
): Promise<string> {
  if (accountId) {
    const r = await db.query(`SELECT 1 FROM accounts WHERE id = $1 AND company_id = $2`, [accountId, companyId]);
    if (!r.rows.length) throw new LedgerError("Counter account not found", 404);
    return accountId;
  }
  if (accountCode) {
    const r = await db.query<{ id: string }>(
      `SELECT id FROM accounts WHERE company_id = $1 AND code = $2`,
      [companyId, accountCode],
    );
    if (!r.rows.length) throw new LedgerError(`Counter account code not found: ${accountCode}`, 404);
    return r.rows[0].id;
  }
  throw new LedgerError("counterAccountId or counterAccountCode required", 400);
}

async function getFxAccount(db: Queryable, companyId: string, id: string) {
  const r = await db.query<{ id: string; bank_account_id: string; currency_code: string; account_id: string; bank_name: string }>(
    `SELECT fa.id, fa.bank_account_id, fa.currency_code, ba.account_id, ba.name AS bank_name
       FROM fx_accounts fa JOIN bank_accounts ba ON ba.id = fa.bank_account_id
      WHERE fa.id = $1 AND fa.company_id = $2`,
    [id, companyId],
  );
  const row = r.rows[0];
  if (!row) throw new LedgerError("FX account not found", 404);
  return row;
}

export async function createFxTransaction(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    fxAccountId?: string;
    date?: string;
    type?: string;
    qty?: string | number;
    rate?: string | number;
    counterAccountId?: string;
    counterAccountCode?: string;
    memo?: string;
  },
) {
  if (!body?.fxAccountId) throw new LedgerError("fxAccountId required", 400);
  const fx = await getFxAccount(db, ctx.companyId, body.fxAccountId);
  if (body.type !== "IN" && body.type !== "OUT") throw new LedgerError("type must be IN or OUT", 400);
  const date = validDate(body.date, "date");
  const qty = positive(body.qty, "qty");
  const counter = await resolveCounter(db, ctx.companyId, body.counterAccountId, body.counterAccountCode);
  let rate: bigint;
  if (body.rate !== undefined && body.rate !== null && body.rate !== "") {
    rate = positive(body.rate, "rate");
  } else {
    rate = await latestRate(db, ctx.companyId, fx.currency_code, date);
  }
  const amount = mulFloor(qty, rate);
  if (body.type === "OUT") {
    const current = await balanceOf(db, ctx.companyId, fx.id);
    if (qty > current) throw new LedgerError("Insufficient foreign currency balance", 400);
  }
  const number = await nextNumber(db, ctx.companyId, "FX", "fx_transactions", undefined, ctx.userId);
  const amt = fmt(amount);
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date,
    memo: body.memo || `Transaksi valas ${number}`,
    source: number,
    userId: ctx.userId,
    lines:
      body.type === "IN"
        ? [
            { accountId: fx.account_id, debit: amt },
            { accountId: counter, credit: amt },
          ]
        : [
            { accountId: counter, debit: amt },
            { accountId: fx.account_id, credit: amt },
          ],
  });
  const id = randomUUID();
  await db.query(
    `INSERT INTO fx_transactions
       (id, company_id, number, fx_account_id, date, type, qty, rate, amount, counter_account_id, journal_id, status, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'POSTED',$12)`,
    [id, ctx.companyId, number, fx.id, date, body.type, fmt(qty), fmt(rate), amt, counter, journal.id, body.memo ?? ""],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "fx_transaction",
    entityId: id,
    detail: { number, journal: journal.number },
  });
  return {
    id,
    number,
    fx_account_id: fx.id,
    date,
    type: body.type,
    qty: fmt(qty),
    rate: fmt(rate),
    amount: amt,
    currency_code: fx.currency_code,
    counter_account_id: counter,
    journal_id: journal.id,
    journalNumber: journal.number,
    status: "POSTED",
    memo: body.memo ?? "",
  };
}

export async function listFxTransactions(db: Queryable, companyId: string) {
  const r = await db.query(
    `SELECT t.id, t.number, t.date::text AS date, t.type, t.qty, t.rate, t.amount,
            fa.currency_code, t.status, ba.name AS bank_name, t.memo,
            t.fx_account_id, t.counter_account_id, t.journal_id
       FROM fx_transactions t
       JOIN fx_accounts fa ON fa.id = t.fx_account_id
       JOIN bank_accounts ba ON ba.id = fa.bank_account_id
      WHERE t.company_id = $1 ORDER BY t.date DESC, t.number DESC`,
    [companyId],
  );
  return { data: r.rows };
}

export async function voidFxTransaction(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const r = await db.query<{
    id: string; number: string; fx_account_id: string; type: string; qty: string; status: string; journal_id: string;
  }>(
    `SELECT id, number, fx_account_id, type, qty, status, journal_id
       FROM fx_transactions WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const tx = r.rows[0];
  if (!tx) throw new LedgerError("FX transaction not found", 404);
  if (tx.status !== "POSTED") throw new LedgerError("FX transaction is not POSTED", 400);
  if (tx.type === "IN") {
    const current = await balanceOf(db, ctx.companyId, tx.fx_account_id);
    if (current - dec(tx.qty) < 0n) throw new LedgerError("Cannot void: negative balance", 400);
  }
  const rev = await reverseJournal(db, ctx.companyId, tx.journal_id, {
    userId: ctx.userId,
    memo: `Reversal of FX transaction ${tx.number}`,
  });
  await db.query(`UPDATE fx_transactions SET status = 'VOID' WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "fx_transaction",
    entityId: id,
    detail: { number: tx.number, reversal: rev.number },
  });
  return { id, number: tx.number, status: "VOID", reversalNumber: rev.number };
}

// ----------------------------------------------------------- Revaluation

export async function createFxRevaluation(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { date?: string; memo?: string },
) {
  const date = validDate(body?.date, "date");
  const dup = await db.query(
    `SELECT 1 FROM fx_revaluations WHERE company_id = $1 AND date = $2 AND status = 'POSTED'`,
    [ctx.companyId, date],
  );
  if (dup.rows.length) throw new LedgerError("Revaluation already exists for this date", 400);

  const accounts = await db.query<{
    id: string; currency_code: string; account_id: string;
  }>(
    `SELECT fa.id, fa.currency_code, ba.account_id
       FROM fx_accounts fa JOIN bank_accounts ba ON ba.id = fa.bank_account_id
      WHERE fa.company_id = $1 ORDER BY fa.id`,
    [ctx.companyId],
  );

  const rows: {
    fxAccountId: string; accountId: string; currencyCode: string; qty: bigint; rate: bigint;
    book: bigint; revalued: bigint; diff: bigint;
  }[] = [];
  for (const a of accounts.rows) {
    const agg = await db.query<{ qty: string; book: string }>(
      `SELECT
         COALESCE((SELECT SUM(CASE WHEN type = 'IN' THEN qty ELSE -qty END)
                     FROM fx_transactions
                    WHERE company_id = $1 AND fx_account_id = $2 AND status = 'POSTED'),0) AS qty,
         COALESCE((SELECT SUM(CASE WHEN type = 'IN' THEN amount ELSE -amount END)
                     FROM fx_transactions
                    WHERE company_id = $1 AND fx_account_id = $2 AND status = 'POSTED'),0)
         + COALESCE((SELECT SUM(l.diff)
                       FROM fx_revaluation_lines l
                       JOIN fx_revaluations rv ON rv.id = l.revaluation_id
                      WHERE l.company_id = $1 AND l.fx_account_id = $2 AND rv.status = 'POSTED'),0) AS book`,
      [ctx.companyId, a.id],
    );
    const qty = dec(agg.rows[0]?.qty ?? "0");
    const book = dec(agg.rows[0]?.book ?? "0");
    if (qty === 0n && book === 0n) continue;
    const rate = await latestRate(db, ctx.companyId, a.currency_code, date);
    const revalued = mulFloor(qty, rate);
    const diff = revalued - book;
    rows.push({ fxAccountId: a.id, accountId: a.account_id, currencyCode: a.currency_code, qty, rate, book, revalued, diff });
  }

  const nonZero = rows.filter((r) => r.diff !== 0n);
  if (nonZero.length === 0) throw new LedgerError("No revaluation difference", 400);

  const gainAccount = await accountIdByCode(db, ctx.companyId, "4200");
  const lossAccount = await accountIdByCode(db, ctx.companyId, "6900");
  const gainTotal = nonZero.filter((r) => r.diff > 0n).reduce((s, r) => s + r.diff, 0n);
  const lossTotal = nonZero.filter((r) => r.diff < 0n).reduce((s, r) => s - r.diff, 0n);

  const lines: { accountId: string; debit?: string; credit?: string }[] = [];
  for (const r of nonZero) {
    if (r.diff > 0n) {
      lines.push({ accountId: r.accountId, debit: fmt(r.diff) });
    } else {
      lines.push({ accountId: r.accountId, credit: fmt(-r.diff) });
    }
  }
  if (gainTotal > 0n) lines.push({ accountId: gainAccount, credit: fmt(gainTotal) });
  if (lossTotal > 0n) lines.push({ accountId: lossAccount, debit: fmt(lossTotal) });

  const number = await nextNumber(db, ctx.companyId, "FXR", "fx_revaluations", undefined, ctx.userId);
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date,
    memo: body.memo || `Revaluasi valas ${number}`,
    source: number,
    userId: ctx.userId,
    lines,
  });

  const id = randomUUID();
  await db.query(
    `INSERT INTO fx_revaluations (id, company_id, number, date, status, journal_id, memo)
     VALUES ($1,$2,$3,$4,'POSTED',$5,$6)`,
    [id, ctx.companyId, number, date, journal.id, body.memo ?? ""],
  );
  for (const r of rows) {
    await db.query(
      `INSERT INTO fx_revaluation_lines
         (id, company_id, revaluation_id, fx_account_id, currency_code, qty, rate, book_value, revalued_value, diff)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [
        randomUUID(), ctx.companyId, id, r.fxAccountId, r.currencyCode,
        fmt(r.qty), fmt(r.rate), fmt(r.book), fmt(r.revalued), fmt(r.diff),
      ],
    );
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "fx_revaluation",
    entityId: id,
    detail: { number, journal: journal.number },
  });
  return {
    id,
    number,
    date,
    status: "POSTED",
    memo: body.memo ?? "",
    journal_id: journal.id,
    journalNumber: journal.number,
    lines: rows.map((r) => ({
      fx_account_id: r.fxAccountId,
      currency_code: r.currencyCode,
      qty: fmt(r.qty),
      rate: fmt(r.rate),
      book_value: fmt(r.book),
      revalued_value: fmt(r.revalued),
      diff: fmt(r.diff),
    })),
  };
}

export async function listFxRevaluations(db: Queryable, companyId: string) {
  const r = await db.query(
    `SELECT id, number, date::text AS date, status, memo, journal_id, created_at
       FROM fx_revaluations WHERE company_id = $1 ORDER BY date DESC, number DESC`,
    [companyId],
  );
  return { data: r.rows };
}

export async function getFxRevaluation(db: Queryable, companyId: string, id: string) {
  const r = await db.query(
    `SELECT id, number, date::text AS date, status, memo, journal_id, created_at
       FROM fx_revaluations WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  const rv = r.rows[0];
  if (!rv) throw new LedgerError("FX revaluation not found", 404);
  const lines = await db.query(
    `SELECT fx_account_id, currency_code, qty, rate, book_value, revalued_value, diff
       FROM fx_revaluation_lines WHERE revaluation_id = $1 AND company_id = $2`,
    [id, companyId],
  );
  return { ...rv, lines: lines.rows };
}

export async function voidFxRevaluation(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const r = await db.query<{ id: string; number: string; status: string; journal_id: string | null }>(
    `SELECT id, number, status, journal_id FROM fx_revaluations WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const rv = r.rows[0];
  if (!rv) throw new LedgerError("FX revaluation not found", 404);
  if (rv.status !== "POSTED") throw new LedgerError("FX revaluation is not POSTED", 400);
  let reversalNumber: string | null = null;
  if (rv.journal_id) {
    const rev = await reverseJournal(db, ctx.companyId, rv.journal_id, {
      userId: ctx.userId,
      memo: `Reversal of FX revaluation ${rv.number}`,
    });
    reversalNumber = rev.number;
  }
  await db.query(`UPDATE fx_revaluations SET status = 'VOID' WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "fx_revaluation",
    entityId: id,
    detail: { number: rv.number, reversal: reversalNumber },
  });
  return { id, number: rv.number, status: "VOID", reversalNumber };
}
