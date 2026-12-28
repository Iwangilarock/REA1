import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber, postJournal, reverseJournal } from "../ledger.js";
import { isValidDateStr } from "./terms.js";
import { getModulePreferenceValues } from "./module-preferences.service.js";

export const PPH_FINAL_KINDS = ["PPH_FINAL", "PPH_4_2", "PPH_15", "PPH_22", "PPH_24"] as const;
const NUMBER_PREFIX: Record<string, string> = {
  PPH_FINAL: "BPF",
  PPH_4_2: "BP42",
  PPH_15: "BP15",
  PPH_22: "BP22",
  PPH_24: "BP24",
};

function dateOnly(v: string | Date | null): string | null {
  if (v === null || v === undefined) return null;
  return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
}

async function accountByCode(db: Queryable, companyId: string, code: string): Promise<{ id: string; type: string }> {
  const r = await db.query<{ id: string; type: string }>(
    `SELECT id, type FROM accounts WHERE company_id = $1 AND code = $2`,
    [companyId, code],
  );
  if (!r.rows.length) throw new LedgerError(`Account code not found: ${code}`, 404);
  return r.rows[0];
}

async function taxForKind(
  db: Queryable,
  companyId: string,
  kind: string,
): Promise<{ accountId: string | null; rate: string | null }> {
  const r = await db.query<{ account_id: string | null; rate: string }>(
    `SELECT account_id, rate FROM taxes
      WHERE company_id = $1 AND kind = $2 AND is_active = true
      ORDER BY code LIMIT 1`,
    [companyId, kind],
  );
  if (!r.rows.length) return { accountId: null, rate: null };
  return { accountId: r.rows[0].account_id, rate: r.rows[0].rate };
}

const SELECT_BASE = `SELECT w.id, w.number, w.date, w.tax_kind, w.type, w.counterpart_name, w.contact_id,
       w.tax_object, w.base_amount, w.rate, w.amount,
       w.expense_account_id, ea.name AS expense_account_name,
       w.revenue_account_id, ra.name AS revenue_account_name,
       w.bank_account_id, ba.name AS bank_account_name,
       w.journal_id, j.number AS journal_number, w.note, w.status,
       w.void_journal_id, w.created_at
  FROM pph_final_withholdings w
  LEFT JOIN accounts ea ON ea.id = w.expense_account_id
  LEFT JOIN accounts ra ON ra.id = w.revenue_account_id
  LEFT JOIN bank_accounts ba ON ba.id = w.bank_account_id
  LEFT JOIN journals j ON j.id = w.journal_id`;

interface Row {
  id: string; number: string; date: string | Date; tax_kind: string; type: string;
  counterpart_name: string; contact_id: string | null; tax_object: string;
  base_amount: string; rate: string; amount: string;
  expense_account_id: string | null; expense_account_name: string | null;
  revenue_account_id: string | null; revenue_account_name: string | null;
  bank_account_id: string; bank_account_name: string | null;
  journal_id: string; journal_number: string | null; note: string;
  status: string; void_journal_id: string | null; created_at: string | Date;
}

function toJson(r: Row) {
  return {
    id: r.id,
    number: r.number,
    date: dateOnly(r.date),
    taxKind: r.tax_kind,
    type: r.type,
    counterpartName: r.counterpart_name,
    contactId: r.contact_id,
    taxObject: r.tax_object,
    baseAmount: fmt(dec(r.base_amount)),
    rate: fmt(dec(r.rate)),
    amount: fmt(dec(r.amount)),
    expenseAccount: r.expense_account_name ?? null,
    revenueAccount: r.revenue_account_name ?? null,
    bankAccount: r.bank_account_name ?? null,
    journalId: r.journal_id,
    journalNumber: r.journal_number ?? null,
    note: r.note,
    status: r.status,
    voidJournalId: r.void_journal_id,
    createdAt: r.created_at,
  };
}

async function getRow(db: Queryable, companyId: string, id: string): Promise<Row> {
  const r = await db.query<Row>(`${SELECT_BASE} WHERE w.id = $1 AND w.company_id = $2`, [id, companyId]);
  if (!r.rows.length) throw new LedgerError("PPh Final withholding not found", 404);
  return r.rows[0];
}

export async function listPphFinalWithholdings(
  db: Queryable,
  companyId: string,
  q: { month?: string; type?: string; kind?: string } = {},
) {
  const where = ["w.company_id = $1"];
  const params: unknown[] = [companyId];
  if (q.month) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(q.month)) throw new LedgerError("month must be YYYY-MM", 400);
    params.push(q.month);
    where.push(`to_char(w.date,'YYYY-MM') = $${params.length}`);
  }
  if (q.type) {
    if (q.type !== "WITHHELD" && q.type !== "RECEIVED") throw new LedgerError("Invalid type", 400);
    params.push(q.type);
    where.push(`w.type = $${params.length}`);
  }
  if (q.kind) {
    if (!(PPH_FINAL_KINDS as readonly string[]).includes(q.kind)) throw new LedgerError("Invalid tax kind", 400);
    params.push(q.kind);
    where.push(`w.tax_kind = $${params.length}`);
  }
  const r = await db.query<Row>(
    `${SELECT_BASE} WHERE ${where.join(" AND ")} ORDER BY w.date DESC, w.number DESC`,
    params,
  );
  let totalBase = 0n;
  let totalAmount = 0n;
  const data = r.rows.map((row) => {
    totalBase += dec(row.base_amount);
    totalAmount += dec(row.amount);
    return toJson(row);
  });
  return { data, total: { baseAmount: fmt(totalBase), amount: fmt(totalAmount) } };
}

export async function getPphFinalWithholding(db: Queryable, companyId: string, id: string) {
  return toJson(await getRow(db, companyId, id));
}

export async function createPphFinalWithholding(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    date?: string;
    taxKind?: string;
    type?: string;
    counterpartName?: string;
    contactId?: string | null;
    taxObject?: string;
    baseAmount?: string | number;
    rate?: string | number;
    expenseAccountId?: string | null;
    revenueAccountId?: string | null;
    bankAccountId?: string;
    note?: string;
  },
) {
  const date = body?.date;
  if (!date || !isValidDateStr(date)) throw new LedgerError("Invalid date", 400);
  const taxKind = body?.taxKind ? String(body.taxKind) : "PPH_FINAL";
  if (!(PPH_FINAL_KINDS as readonly string[]).includes(taxKind)) throw new LedgerError("Invalid tax kind", 400);
  const type = body?.type;
  if (type !== "WITHHELD" && type !== "RECEIVED") throw new LedgerError("Invalid type", 400);
  const counterpartName = typeof body?.counterpartName === "string" ? body.counterpartName.trim() : "";
  if (!counterpartName) throw new LedgerError("counterpartName required", 400);
  const taxObject = typeof body?.taxObject === "string" ? body.taxObject.trim() : "";
  if (!taxObject) throw new LedgerError("taxObject required", 400);

  if (body?.baseAmount === undefined || body?.baseAmount === null || body?.baseAmount === "") {
    throw new LedgerError("baseAmount required", 400);
  }
  const baseAmount = dec(body.baseAmount);
  if (baseAmount <= 0n) throw new LedgerError("baseAmount must be greater than 0", 400);

  const master = await taxForKind(db, ctx.companyId, taxKind);
  let rate: bigint;
  if (body?.rate !== undefined && body?.rate !== null && body?.rate !== "") {
    rate = dec(body.rate);
  } else {
    rate = master.rate !== null ? dec(master.rate) : dec("0");
  }
  if (rate <= 0n || rate > dec("100")) {
    throw new LedgerError("rate must be greater than 0 and at most 100", 400);
  }

  const amount = (baseAmount * rate) / 1_000_000n;

  let contactId: string | null = null;
  if (body?.contactId !== undefined && body?.contactId !== null && body?.contactId !== "") {
    const c = await db.query(`SELECT 1 FROM contacts WHERE id = $1 AND company_id = $2`, [body.contactId, ctx.companyId]);
    if (!c.rows.length) throw new LedgerError("Contact not found", 400);
    contactId = body.contactId;
  }

  if (!body?.bankAccountId) throw new LedgerError("Bank account not found", 400);
  const bankRes = await db.query<{ id: string; account_id: string }>(
    `SELECT id, account_id FROM bank_accounts WHERE id = $1 AND company_id = $2`,
    [body.bankAccountId, ctx.companyId],
  );
  const bank = bankRes.rows[0];
  if (!bank) throw new LedgerError("Bank account not found", 400);

  const taxAccount = master.accountId
    ? { id: master.accountId }
    : await accountByCode(db, ctx.companyId, String((await getModulePreferenceValues(db, ctx.companyId, "tax")).pphPayableAccount || "2200"));
  let expenseAccountId: string | null = null;
  let revenueAccountId: string | null = null;
  const lines: { accountId: string; debit?: string; credit?: string }[] = [];
  let memo: string;

  if (type === "WITHHELD") {
    const exp = body.expenseAccountId
      ? await db.query<{ id: string; type: string }>(
          `SELECT id, type FROM accounts WHERE id = $1 AND company_id = $2`,
          [body.expenseAccountId, ctx.companyId],
        )
      : { rows: [] as { id: string; type: string }[] };
    if (!exp.rows.length || exp.rows[0].type !== "EXPENSE") {
      throw new LedgerError("Expense account must be an EXPENSE account", 400);
    }
    expenseAccountId = exp.rows[0].id;
    const net = baseAmount - amount;
    lines.push({ accountId: expenseAccountId, debit: fmt(baseAmount) });
    lines.push({ accountId: taxAccount.id, credit: fmt(amount) });
    if (net > 0n) lines.push({ accountId: bank.account_id, credit: fmt(net) });
    memo = `PPh Final dipotong ${counterpartName} - ${taxObject}`;
  } else {
    let rev: { id: string; type: string } | undefined;
    if (body.revenueAccountId) {
      const r = await db.query<{ id: string; type: string }>(
        `SELECT id, type FROM accounts WHERE id = $1 AND company_id = $2`,
        [body.revenueAccountId, ctx.companyId],
      );
      rev = r.rows[0];
      if (!rev) throw new LedgerError("Revenue account not found", 400);
    } else {
      const r = await db.query<{ id: string; type: string }>(
        `SELECT id, type FROM accounts WHERE company_id = $1 AND code = '4100'`,
        [ctx.companyId],
      );
      rev = r.rows[0];
      if (!rev) throw new LedgerError("Revenue account not found", 400);
    }
    if (rev.type !== "REVENUE") throw new LedgerError("Revenue account must be a REVENUE account", 400);
    revenueAccountId = rev.id;
    const prepaid = await accountByCode(db, ctx.companyId, String((await getModulePreferenceValues(db, ctx.companyId, "tax")).pphPrepaidAccount || "1160"));
    const received = baseAmount - amount;
    if (received > 0n) lines.push({ accountId: bank.account_id, debit: fmt(received) });
    lines.push({ accountId: prepaid.id, debit: fmt(amount) });
    lines.push({ accountId: revenueAccountId, credit: fmt(baseAmount) });
    memo = `PPh Final dipotong pihak lain ${counterpartName} - ${taxObject}`;
  }

  const number = await nextNumber(db, ctx.companyId, NUMBER_PREFIX[taxKind], "pph_final_withholdings", undefined, ctx.userId);
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date,
    memo,
    source: number,
    userId: ctx.userId,
    lines,
  });

  const id = randomUUID();
  await db.query(
    `INSERT INTO pph_final_withholdings
       (id, company_id, number, date, tax_kind, type, counterpart_name, contact_id, tax_object,
        base_amount, rate, amount, expense_account_id, revenue_account_id, bank_account_id,
        journal_id, note)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
    [
      id, ctx.companyId, number, date, taxKind, type, counterpartName, contactId, taxObject,
      fmt(baseAmount), fmt(rate), fmt(amount), expenseAccountId, revenueAccountId,
      bank.id, journal.id, typeof body?.note === "string" ? body.note : "",
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "pph_final_withholding",
    entityId: id,
    detail: { number, journal: journal.number, taxKind, type, amount: fmt(amount) },
  });
  return toJson(await getRow(db, ctx.companyId, id));
}

export async function voidPphFinalWithholding(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const cur = await getRow(db, ctx.companyId, id);
  if (cur.status === "VOID") throw new LedgerError("PPh Final withholding already voided", 409);
  const j = await db.query<{ date: string | Date }>(
    `SELECT date FROM journals WHERE id = $1 AND company_id = $2`,
    [cur.journal_id, ctx.companyId],
  );
  const date = j.rows[0] ? dateOnly(j.rows[0].date) ?? undefined : undefined;
  const rev = await reverseJournal(db, ctx.companyId, cur.journal_id, {
    userId: ctx.userId,
    date,
    memo: `Reversal of PPh Final withholding ${cur.number}`,
  });
  await db.query(
    `UPDATE pph_final_withholdings SET status = 'VOID', void_journal_id = $1 WHERE id = $2 AND company_id = $3`,
    [rev.id, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "pph_final_withholding",
    entityId: id,
    detail: { number: cur.number, reversal: rev.number },
  });
  return toJson(await getRow(db, ctx.companyId, id));
}

// SPT Masa PPh Final (PPh 4 ayat 2 / 15 / 22 / 24) ringkasan per jenis & objek pajak.
export async function pphFinalReturn(db: Queryable, companyId: string, month?: string) {
  const m = month && month !== "" ? month : new Date().toISOString().slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) throw new LedgerError("month must be YYYY-MM", 400);
  const r = await db.query<{
    tax_kind: string; type: string; counterpart_name: string; tax_object: string;
    count: number; base_amount: string; amount: string;
  }>(
    `SELECT tax_kind, type, counterpart_name, tax_object, count(*)::int AS count,
            COALESCE(SUM(base_amount),0) AS base_amount,
            COALESCE(SUM(amount),0) AS amount
       FROM pph_final_withholdings
      WHERE company_id = $1 AND status = 'POSTED' AND to_char(date,'YYYY-MM') = $2
      GROUP BY tax_kind, type, counterpart_name, tax_object
      ORDER BY tax_kind, type, counterpart_name, tax_object`,
    [companyId, m],
  );
  let withheldBase = 0n;
  let withheldAmount = 0n;
  let receivedBase = 0n;
  let receivedAmount = 0n;
  const rows = r.rows.map((row) => {
    const base = dec(row.base_amount);
    const amount = dec(row.amount);
    if (row.type === "WITHHELD") {
      withheldBase += base;
      withheldAmount += amount;
    } else {
      receivedBase += base;
      receivedAmount += amount;
    }
    return {
      taxKind: row.tax_kind,
      type: row.type,
      counterpartName: row.counterpart_name,
      taxObject: row.tax_object,
      count: row.count,
      baseAmount: fmt(base),
      amount: fmt(amount),
    };
  });
  return {
    month: m,
    rows,
    totals: {
      withheld: { baseAmount: fmt(withheldBase), amount: fmt(withheldAmount) },
      received: { baseAmount: fmt(receivedBase), amount: fmt(receivedAmount) },
      baseAmount: fmt(withheldBase + receivedBase),
      amount: fmt(withheldAmount + receivedAmount),
    },
  };
}

export async function pphFinalReturnCsv(db: Queryable, companyId: string, month?: string) {
  const rep = await pphFinalReturn(db, companyId, month);
  return {
    filename: `pph-final-return-${rep.month}.csv`,
    header: ["Bulan", "Jenis Pajak", "Jenis", "Nama Pemotong/Dipotong", "Objek Pajak", "Jumlah", "Dasar", "PPh Final"],
    rows: rep.rows.map((row) => [
      rep.month,
      row.taxKind,
      row.type,
      row.counterpartName,
      row.taxObject,
      row.count,
      row.baseAmount,
      row.amount,
    ]),
  };
}

export async function pphFinalBupot(db: Queryable, companyId: string, month?: string) {
  const m = month && month !== "" ? month : new Date().toISOString().slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) throw new LedgerError("month must be YYYY-MM", 400);
  const r = await db.query<Row>(
    `${SELECT_BASE} WHERE w.company_id = $1 AND w.status = 'POSTED' AND to_char(w.date,'YYYY-MM') = $2
      ORDER BY w.date, w.number`,
    [companyId, m],
  );
  let base = 0n;
  let amount = 0n;
  const rows = r.rows.map((row) => {
    base += dec(row.base_amount);
    amount += dec(row.amount);
    return toJson(row);
  });
  return { month: m, rows, total: { baseAmount: fmt(base), amount: fmt(amount) } };
}

// PPh 15 (pelayaran/penerbangan dalam negeri): norma atas peredaran bruto.
export const PPH15_NORMA = [
  { code: "PENERBANGAN_DALAM_NEGERI", label: "Penerbangan dalam negeri", rate: "1.2" },
  { code: "PELAYARAN_DALAM_NEGERI", label: "Pelayaran dalam negeri", rate: "1.8" },
] as const;

function monthOrCurrent(month?: string): string {
  const m = month && month !== "" ? month : new Date().toISOString().slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) throw new LedgerError("month must be YYYY-MM", 400);
  return m;
}

export async function pph15Return(db: Queryable, companyId: string, month?: string) {
  const m = monthOrCurrent(month);
  const r = await db.query<{
    counterpart_name: string; tax_object: string; type: string; count: number;
    base_amount: string; amount: string;
  }>(
    `SELECT counterpart_name, tax_object, type, count(*)::int AS count,
            COALESCE(sum(base_amount),0) AS base_amount, COALESCE(sum(amount),0) AS amount
       FROM pph_final_withholdings
      WHERE company_id = $1 AND status = 'POSTED' AND tax_kind = 'PPH_15'
        AND to_char(date,'YYYY-MM') = $2
      GROUP BY counterpart_name, tax_object, type
      ORDER BY counterpart_name, tax_object`,
    [companyId, m],
  );
  let base = 0n;
  let amount = 0n;
  const rows = r.rows.map((row) => {
    base += dec(row.base_amount);
    amount += dec(row.amount);
    const norma = PPH15_NORMA.find((n) => n.code === row.tax_object);
    return {
      counterpartName: row.counterpart_name,
      taxObject: row.tax_object,
      normaLabel: norma ? norma.label : row.tax_object,
      normaRate: norma ? norma.rate : null,
      type: row.type,
      count: row.count,
      baseAmount: fmt(dec(row.base_amount)),
      amount: fmt(dec(row.amount)),
    };
  });
  return {
    month: m,
    norma: PPH15_NORMA,
    rows,
    total: {
      count: rows.reduce((n, x) => n + x.count, 0),
      baseAmount: fmt(base),
      amount: fmt(amount),
    },
  };
}

export async function pph15ReturnCsv(db: Queryable, companyId: string, month?: string) {
  const rep = await pph15Return(db, companyId, month);
  return {
    filename: `spt-pph15-${rep.month}.csv`,
    header: ["Masa", "Pihak", "Objek Pajak", "Tipe", "Jumlah", "DPP", "PPh 15"],
    rows: rep.rows.map((row) => [
      rep.month, row.counterpartName, row.taxObject, row.type,
      String(row.count), row.baseAmount, row.amount,
    ]),
  };
}

export async function pph15Bupot(db: Queryable, companyId: string, month?: string) {
  const m = monthOrCurrent(month);
  const r = await db.query<Row>(
    `${SELECT_BASE} WHERE w.company_id = $1 AND w.status = 'POSTED' AND w.tax_kind = 'PPH_15'
       AND to_char(w.date,'YYYY-MM') = $2
     ORDER BY w.date, w.number`,
    [companyId, m],
  );
  let base = 0n;
  let amount = 0n;
  const rows = r.rows.map((row) => {
    base += dec(row.base_amount);
    amount += dec(row.amount);
    const norma = PPH15_NORMA.find((n) => n.code === row.tax_object);
    return { ...toJson(row), normaLabel: norma ? norma.label : row.tax_object, normaRate: norma ? norma.rate : null };
  });
  return { month: m, rows, total: { count: rows.length, baseAmount: fmt(base), amount: fmt(amount) } };
}
