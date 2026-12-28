import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber, postJournal } from "../ledger.js";

const SCALE = 10000n;

function isValidDate(s: string | undefined): s is string {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function positive(v: unknown, label: string): bigint {
  if (v === undefined || v === null || v === "") throw new LedgerError(`${label} required`, 400);
  const n = dec(v as string | number);
  if (n <= 0n) throw new LedgerError(`${label} must be greater than 0`, 400);
  return n;
}

function nonNegative(v: unknown, label: string): bigint {
  if (v === undefined || v === null || v === "") return 0n;
  const n = dec(v as string | number);
  if (n < 0n) throw new LedgerError(`${label} cannot be negative`, 400);
  return n;
}

function roundDiv(n: bigint, d: bigint): bigint {
  return (n + d / 2n) / d;
}

async function accountIdByCode(db: Queryable, companyId: string, code: string): Promise<string> {
  const r = await db.query<{ id: string }>(`SELECT id FROM accounts WHERE company_id = $1 AND code = $2`, [
    companyId,
    code,
  ]);
  if (!r.rows.length) throw new LedgerError(`Account code not found: ${code}`, 404);
  return r.rows[0].id;
}

async function resolveBank(
  db: Queryable,
  companyId: string,
  bankAccountId: string | undefined | null,
): Promise<{ id: string; accountId: string }> {
  const r = bankAccountId
    ? await db.query<{ id: string; account_id: string }>(
        `SELECT id, account_id FROM bank_accounts WHERE id = $1 AND company_id = $2`,
        [bankAccountId, companyId],
      )
    : await db.query<{ id: string; account_id: string }>(
        `SELECT id, account_id FROM bank_accounts WHERE company_id = $1 ORDER BY created_at, id LIMIT 1`,
        [companyId],
      );
  const row = r.rows[0];
  if (!row) throw new LedgerError("Bank account not found", 404);
  return { id: row.id, accountId: row.account_id };
}

interface BankLoanRow {
  id: string;
  number: string;
  date: string | Date;
  bank_name: string;
  contract_no: string;
  principal: string;
  interest_rate: string;
  interest_amount: string;
  total_amount: string;
  installments: number;
  installment_amount: string;
  paid_principal: string;
  paid_interest: string;
  bank_account_id: string;
  journal_id: string | null;
  status: string;
  memo: string;
  created_at: string | Date;
}

const LOAN_COLS = `l.id, l.number, l.date, l.bank_name, l.contract_no, l.principal,
  l.interest_rate, l.interest_amount, l.total_amount, l.installments,
  l.installment_amount, l.paid_principal, l.paid_interest, l.bank_account_id,
  l.journal_id, l.status, l.memo, l.created_at`;

async function getLoanRow(db: Queryable, companyId: string, id: string): Promise<BankLoanRow> {
  const r = await db.query<BankLoanRow>(
    `SELECT ${LOAN_COLS} FROM bank_loans l WHERE l.id = $1 AND l.company_id = $2`,
    [id, companyId],
  );
  const row = r.rows[0];
  if (!row) throw new LedgerError("Bank loan not found", 404);
  return row;
}

function remainingOf(l: BankLoanRow): string {
  const rem = dec(l.total_amount) - dec(l.paid_principal) - dec(l.paid_interest);
  return fmt(rem > 0n ? rem : 0n);
}

function toJson(l: BankLoanRow) {
  return {
    id: l.id,
    number: l.number,
    date: l.date,
    bankName: l.bank_name,
    contractNo: l.contract_no,
    principal: l.principal,
    interestRate: l.interest_rate,
    interestAmount: l.interest_amount,
    totalAmount: l.total_amount,
    installments: l.installments,
    installmentAmount: l.installment_amount,
    paidPrincipal: l.paid_principal,
    paidInterest: l.paid_interest,
    remaining: remainingOf(l),
    bankAccountId: l.bank_account_id,
    journalId: l.journal_id,
    status: l.status,
    memo: l.memo,
    createdAt: l.created_at,
  };
}

async function getPayments(db: Queryable, companyId: string, loanId: string) {
  const r = await db.query(
    `SELECT p.id, p.number, p.date, p.amount, p.principal_portion, p.interest_portion,
            p.bank_account_id, p.journal_id, p.memo, p.created_at,
            b.name AS bank_name
       FROM bank_loan_payments p
       LEFT JOIN bank_accounts b ON b.id = p.bank_account_id AND b.company_id = p.company_id
      WHERE p.loan_id = $1 AND p.company_id = $2
      ORDER BY p.date, p.created_at`,
    [loanId, companyId],
  );
  return r.rows.map((p) => ({
    id: p.id,
    number: p.number,
    date: p.date,
    amount: p.amount,
    principalPortion: p.principal_portion,
    interestPortion: p.interest_portion,
    bankAccountId: p.bank_account_id,
    bankName: p.bank_name ?? "",
    journalId: p.journal_id,
    memo: p.memo,
    createdAt: p.created_at,
  }));
}

export interface CreateBankLoanInput {
  date: string;
  bankName: string;
  contractNo?: string;
  amount: string | number;
  interestRate?: string | number;
  installments?: number;
  bankAccountId?: string;
  memo?: string;
}

export async function createBankLoan(db: Queryable, ctx: { companyId: string; userId: string }, body: CreateBankLoanInput) {
  if (!body || typeof body.bankName !== "string" || !body.bankName.trim()) {
    throw new LedgerError("bankName required", 400);
  }
  if (!isValidDate(body.date)) throw new LedgerError("Invalid date", 400);
  const principal = positive(body.amount, "amount");
  const rate = nonNegative(body.interestRate, "interestRate");
  if (rate > dec(100)) throw new LedgerError("interestRate cannot exceed 100", 400);
  const installments = body.installments ?? 1;
  if (!Number.isInteger(installments) || installments < 1) {
    throw new LedgerError("installments must be a positive integer", 400);
  }
  const interest = roundDiv(principal * rate, 100n * SCALE);
  const total = principal + interest;
  const installmentAmount = (total + BigInt(installments) - 1n) / BigInt(installments);
  const bank = await resolveBank(db, ctx.companyId, body.bankAccountId);
  const payable = await accountIdByCode(db, ctx.companyId, "2120");
  const number = await nextNumber(db, ctx.companyId, "BL", "bank_loans", body.date, ctx.userId);
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date: body.date,
    memo: `Pinjaman bank ${number}`,
    source: number,
    userId: ctx.userId,
    lines: [
      { accountId: bank.accountId, debit: fmt(principal) },
      { accountId: payable, credit: fmt(principal) },
    ],
  });
  const id = randomUUID();
  await db.query(
    `INSERT INTO bank_loans
       (id, company_id, number, date, bank_name, contract_no, principal, interest_rate, interest_amount,
        total_amount, installments, installment_amount, bank_account_id, journal_id, status, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'ACTIVE',$15)`,
    [
      id,
      ctx.companyId,
      number,
      body.date,
      body.bankName.trim(),
      String(body.contractNo ?? ""),
      fmt(principal),
      fmt(rate),
      fmt(interest),
      fmt(total),
      installments,
      fmt(installmentAmount),
      bank.id,
      journal.id,
      String(body.memo ?? ""),
    ],
  );
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "bank_loan.create", entity: "bank_loan", entityId: id, detail: { number, principal: fmt(principal) } });
  const row = await getLoanRow(db, ctx.companyId, id);
  return { ...toJson(row), payments: await getPayments(db, ctx.companyId, id) };
}

export async function listBankLoans(
  db: Queryable,
  companyId: string,
  filters: { status?: string; bankName?: string } = {},
) {
  const conds = ["l.company_id = $1"];
  const params: unknown[] = [companyId];
  if (filters.status) {
    params.push(filters.status.toUpperCase());
    conds.push(`l.status = $${params.length}`);
  }
  if (filters.bankName) {
    params.push(`%${filters.bankName}%`);
    conds.push(`l.bank_name ILIKE $${params.length}`);
  }
  const r = await db.query<BankLoanRow>(
    `SELECT ${LOAN_COLS} FROM bank_loans l WHERE ${conds.join(" AND ")} ORDER BY l.date, l.created_at`,
    params,
  );
  return { data: r.rows.map(toJson) };
}

export async function getBankLoan(db: Queryable, companyId: string, id: string) {
  const row = await getLoanRow(db, companyId, id);
  return { ...toJson(row), payments: await getPayments(db, companyId, id) };
}

export async function addBankLoanPayment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  loanId: string,
  body: { date: string; amount: string | number; bankAccountId?: string; memo?: string },
) {
  if (!body || !isValidDate(body.date)) throw new LedgerError("Invalid date", 400);
  const row = await getLoanRow(db, ctx.companyId, loanId);
  if (row.status === "VOID") throw new LedgerError("Loan is void", 400);
  if (row.status === "PAID") throw new LedgerError("Loan is already paid", 400);
  const amount = positive(body.amount, "amount");
  const remaining = dec(row.total_amount) - dec(row.paid_principal) - dec(row.paid_interest);
  if (amount > remaining) throw new LedgerError("amount exceeds remaining loan balance", 400);
  const remainingPrincipal = dec(row.principal) - dec(row.paid_principal);
  const principalPortion = amount < remainingPrincipal ? amount : remainingPrincipal;
  const interestPortion = amount - principalPortion;
  const bank = await resolveBank(db, ctx.companyId, body.bankAccountId);
  const payable = await accountIdByCode(db, ctx.companyId, "2120");
  const interestExpense = await accountIdByCode(db, ctx.companyId, "6240");
  const number = await nextNumber(db, ctx.companyId, "BLP", "bank_loan_payments", body.date, ctx.userId);
  const lines: { accountId: string; debit?: string; credit?: string }[] = [];
  if (principalPortion > 0n) lines.push({ accountId: payable, debit: fmt(principalPortion) });
  if (interestPortion > 0n) lines.push({ accountId: interestExpense, debit: fmt(interestPortion) });
  lines.push({ accountId: bank.accountId, credit: fmt(amount) });
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date: body.date,
    memo: `Angsuran pinjaman bank ${row.number}`,
    source: number,
    userId: ctx.userId,
    lines,
  });
  const newPaidPrincipal = dec(row.paid_principal) + principalPortion;
  const newPaidInterest = dec(row.paid_interest) + interestPortion;
  const paidOff = newPaidPrincipal >= dec(row.principal) && newPaidInterest >= dec(row.interest_amount);
  await db.query(
    `INSERT INTO bank_loan_payments
       (id, company_id, loan_id, number, date, amount, principal_portion, interest_portion,
        bank_account_id, journal_id, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      randomUUID(),
      ctx.companyId,
      loanId,
      number,
      body.date,
      fmt(amount),
      fmt(principalPortion),
      fmt(interestPortion),
      bank.id,
      journal.id,
      String(body.memo ?? ""),
    ],
  );
  await db.query(
    `UPDATE bank_loans SET paid_principal = $1, paid_interest = $2, status = $3 WHERE id = $4 AND company_id = $5`,
    [fmt(newPaidPrincipal), fmt(newPaidInterest), paidOff ? "PAID" : "ACTIVE", loanId, ctx.companyId],
  );
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "bank_loan.payment", entity: "bank_loan", entityId: loanId, detail: { number, amount: fmt(amount) } });
  return getBankLoan(db, ctx.companyId, loanId);
}

export async function voidBankLoan(db: Queryable, ctx: { companyId: string; userId: string }, id: string) {
  const row = await getLoanRow(db, ctx.companyId, id);
  if (row.status === "VOID") throw new LedgerError("Loan is already void", 400);
  const pay = await db.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM bank_loan_payments WHERE loan_id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  if (Number(pay.rows[0].n) > 0) throw new LedgerError("Cannot void loan with payments", 400);
  if (row.journal_id) {
    // Mirror the lines instead of reverseJournal(): that helper also marks the original journal VOID,
    // which drops it from reports while leaving the reversal posted (reports filter status = 'POSTED').
    const lines = await db.query<{ account_id: string; debit: string; credit: string }>(
      `SELECT account_id, debit, credit FROM journal_lines WHERE journal_id = $1`,
      [row.journal_id],
    );
    await postJournal(db, {
      companyId: ctx.companyId,
      date: new Date().toISOString().slice(0, 10),
      memo: `Void pinjaman bank ${row.number}`,
      source: "JV",
      userId: ctx.userId,
      lines: lines.rows.map((l) => ({ accountId: l.account_id, debit: l.credit, credit: l.debit })),
    });
  }
  await db.query(`UPDATE bank_loans SET status = 'VOID' WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "bank_loan.void", entity: "bank_loan", entityId: id, detail: { number: row.number } });
  return getBankLoan(db, ctx.companyId, id);
}

export async function bankLoanReport(
  db: Queryable,
  companyId: string,
  opts: { bankName?: string; from?: string; to?: string } = {},
) {
  const conds = ["l.company_id = $1"];
  const params: unknown[] = [companyId];
  if (opts.bankName) {
    params.push(`%${opts.bankName}%`);
    conds.push(`l.bank_name ILIKE $${params.length}`);
  }
  if (opts.from) {
    if (!isValidDate(opts.from)) throw new LedgerError("Invalid date", 400);
    params.push(opts.from);
    conds.push(`l.date >= $${params.length}`);
  }
  if (opts.to) {
    if (!isValidDate(opts.to)) throw new LedgerError("Invalid date", 400);
    params.push(opts.to);
    conds.push(`l.date <= $${params.length}`);
  }
  const r = await db.query<BankLoanRow>(
    `SELECT ${LOAN_COLS} FROM bank_loans l WHERE ${conds.join(" AND ")} ORDER BY l.date, l.created_at`,
    params,
  );
  let totalPrincipal = 0n;
  let totalInterest = 0n;
  let totalPaid = 0n;
  let totalRemaining = 0n;
  const byBank = new Map<string, { bankName: string; loans: number; principal: bigint; paid: bigint; remaining: bigint }>();
  for (const l of r.rows) {
    if (l.status === "VOID") continue;
    const p = dec(l.principal);
    const interest = dec(l.interest_amount);
    const paid = dec(l.paid_principal) + dec(l.paid_interest);
    const remaining = dec(l.total_amount) - paid;
    totalPrincipal += p;
    totalInterest += interest;
    totalPaid += paid;
    totalRemaining += remaining > 0n ? remaining : 0n;
    const cur = byBank.get(l.bank_name) ?? { bankName: l.bank_name, loans: 0, principal: 0n, paid: 0n, remaining: 0n };
    cur.loans += 1;
    cur.principal += p;
    cur.paid += paid;
    cur.remaining += remaining > 0n ? remaining : 0n;
    byBank.set(l.bank_name, cur);
  }
  return {
    data: r.rows.map(toJson),
    summary: Array.from(byBank.values()).map((b) => ({
      bankName: b.bankName,
      loans: b.loans,
      principal: fmt(b.principal),
      paid: fmt(b.paid),
      remaining: fmt(b.remaining),
    })),
    totals: {
      principal: fmt(totalPrincipal),
      interest: fmt(totalInterest),
      paid: fmt(totalPaid),
      remaining: fmt(totalRemaining),
    },
  };
}
