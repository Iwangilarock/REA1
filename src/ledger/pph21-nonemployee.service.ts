import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber, postJournal, reverseJournal } from "../ledger.js";
import { resolveTaxBranchId } from "./tax-branch.js";
import { isValidDateStr } from "./terms.js";
import { getModulePreferenceValues } from "./module-preferences.service.js";

export const PPH21_KINDS = ["PPH_21", "PPH_26"] as const;
const NUMBER_PREFIX: Record<string, string> = { PPH_21: "BP21", PPH_26: "BP26" };
const TAX_MASTER_KIND: Record<string, string> = { PPH_21: "PPH21", PPH_26: "PPH26" };
const PREF_COLUMN: Record<string, string> = { PPH_21: "default_pph21_rate", PPH_26: "default_pph26_rate" };
const LABEL: Record<string, string> = { PPH_21: "PPh 21", PPH_26: "PPh 26" };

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

async function defaultRate(db: Queryable, companyId: string, taxKind: string): Promise<bigint> {
  const column = PREF_COLUMN[taxKind];
  const r = await db.query<{ rate: string }>(
    `SELECT ${column} AS rate FROM company_settings WHERE company_id = $1`,
    [companyId],
  );
  if (!r.rows.length) return dec(taxKind === "PPH_26" ? "20" : "5");
  return dec(r.rows[0].rate);
}

const SELECT_BASE = `SELECT w.id, w.number, w.date, w.tax_kind, w.type, w.counterpart_name, w.counterpart_tin,
       w.counterpart_country, w.counterpart_address, w.counterpart_dob, w.counterpart_birth_city,
       w.counterpart_passport, w.counterpart_kitas, w.counterpart_receipt_number, w.status_tax_exemption,
       w.tax_certificate, w.tax_object_code, w.tax_object, w.gross_amount, w.deemed, w.rate, w.amount,
       w.document_type, w.document_number, w.document_date, w.contact_id,
       w.expense_account_id, ea.name AS expense_account_name,
       w.revenue_account_id, ra.name AS revenue_account_name,
       w.bank_account_id, ba.name AS bank_account_name,
       w.journal_id, j.number AS journal_number, w.note, w.status,
       w.void_journal_id, w.created_at
  FROM pph21_withholdings w
  LEFT JOIN accounts ea ON ea.id = w.expense_account_id
  LEFT JOIN accounts ra ON ra.id = w.revenue_account_id
  LEFT JOIN bank_accounts ba ON ba.id = w.bank_account_id
  LEFT JOIN journals j ON j.id = w.journal_id`;

interface Row {
  id: string; number: string; date: string | Date; tax_kind: string; type: string;
  counterpart_name: string; counterpart_tin: string; counterpart_country: string;
  counterpart_address: string; counterpart_dob: string | Date | null; counterpart_birth_city: string;
  counterpart_passport: string; counterpart_kitas: string; counterpart_receipt_number: string;
  status_tax_exemption: string; tax_certificate: string; tax_object_code: string; tax_object: string;
  gross_amount: string; deemed: string; rate: string; amount: string;
  document_type: string; document_number: string; document_date: string | Date | null;
  contact_id: string | null;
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
    counterpartTin: r.counterpart_tin,
    counterpartCountry: r.counterpart_country,
    counterpartAddress: r.counterpart_address,
    counterpartDob: dateOnly(r.counterpart_dob),
    counterpartBirthCity: r.counterpart_birth_city,
    counterpartPassport: r.counterpart_passport,
    counterpartKitas: r.counterpart_kitas,
    counterpartReceiptNumber: r.counterpart_receipt_number,
    statusTaxExemption: r.status_tax_exemption,
    taxCertificate: r.tax_certificate,
    taxObjectCode: r.tax_object_code,
    taxObject: r.tax_object,
    grossAmount: fmt(dec(r.gross_amount)),
    deemed: fmt(dec(r.deemed)),
    rate: fmt(dec(r.rate)),
    amount: fmt(dec(r.amount)),
    documentType: r.document_type,
    documentNumber: r.document_number,
    documentDate: dateOnly(r.document_date),
    contactId: r.contact_id,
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
  if (!r.rows.length) throw new LedgerError("PPh 21/26 withholding not found", 404);
  return r.rows[0];
}

export async function listPph21Withholdings(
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
    if (!(PPH21_KINDS as readonly string[]).includes(q.kind)) throw new LedgerError("Invalid tax kind", 400);
    params.push(q.kind);
    where.push(`w.tax_kind = $${params.length}`);
  }
  const r = await db.query<Row>(
    `${SELECT_BASE} WHERE ${where.join(" AND ")} ORDER BY w.date DESC, w.number DESC`,
    params,
  );
  let totalGross = 0n;
  let totalAmount = 0n;
  const data = r.rows.map((row) => {
    totalGross += dec(row.gross_amount);
    totalAmount += dec(row.amount);
    return toJson(row);
  });
  return { data, total: { grossAmount: fmt(totalGross), amount: fmt(totalAmount) } };
}

export async function getPph21Withholding(db: Queryable, companyId: string, id: string) {
  return toJson(await getRow(db, companyId, id));
}

function optionalStr(v: unknown, max = 200): string {
  if (typeof v !== "string") return "";
  const s = v.trim();
  if (s.length > max) throw new LedgerError(`Field too long (max ${max})`, 400);
  return s;
}

export async function createPph21Withholding(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    date?: string;
    taxKind?: string;
    type?: string;
    counterpartName?: string;
    counterpartTin?: string;
    counterpartCountry?: string;
    counterpartAddress?: string;
    counterpartDob?: string | null;
    counterpartBirthCity?: string;
    counterpartPassport?: string;
    counterpartKitas?: string;
    counterpartReceiptNumber?: string;
    statusTaxExemption?: string;
    taxCertificate?: string;
    taxObjectCode?: string;
    taxObject?: string;
    grossAmount?: string | number;
    deemed?: string | number;
    rate?: string | number;
    documentType?: string;
    documentNumber?: string;
    documentDate?: string | null;
    contactId?: string | null;
    expenseAccountId?: string | null;
    revenueAccountId?: string | null;
    bankAccountId?: string;
    note?: string;
    branchId?: string | null;
  },
) {
  const date = body?.date;
  if (!date || !isValidDateStr(date)) throw new LedgerError("Invalid date", 400);
  const branchId = await resolveTaxBranchId(db, ctx.companyId, body?.branchId);
  const taxKind = body?.taxKind ? String(body.taxKind) : "PPH_21";
  if (!(PPH21_KINDS as readonly string[]).includes(taxKind)) throw new LedgerError("Invalid tax kind", 400);
  const type = body?.type;
  if (type !== "WITHHELD" && type !== "RECEIVED") throw new LedgerError("Invalid type", 400);
  const counterpartName = typeof body?.counterpartName === "string" ? body.counterpartName.trim() : "";
  if (!counterpartName) throw new LedgerError("counterpartName required", 400);
  const taxObjectCode = typeof body?.taxObjectCode === "string" ? body.taxObjectCode.trim() : "";
  if (!taxObjectCode) throw new LedgerError("taxObjectCode required", 400);
  const taxObject = typeof body?.taxObject === "string" ? body.taxObject.trim() : "";

  if (body?.grossAmount === undefined || body?.grossAmount === null || body?.grossAmount === "") {
    throw new LedgerError("grossAmount required", 400);
  }
  const grossAmount = dec(body.grossAmount);
  if (grossAmount <= 0n) throw new LedgerError("grossAmount must be greater than 0", 400);

  let deemed = dec("100");
  if (body?.deemed !== undefined && body?.deemed !== null && body?.deemed !== "") {
    deemed = dec(body.deemed);
  }
  if (deemed <= 0n || deemed > dec("100")) {
    throw new LedgerError("deemed must be greater than 0 and at most 100", 400);
  }

  const master = await taxForKind(db, ctx.companyId, TAX_MASTER_KIND[taxKind]);
  let rate: bigint;
  if (body?.rate !== undefined && body?.rate !== null && body?.rate !== "") {
    rate = dec(body.rate);
  } else if (master.rate !== null) {
    rate = dec(master.rate);
  } else {
    rate = await defaultRate(db, ctx.companyId, taxKind);
  }
  if (rate <= 0n || rate > dec("100")) {
    throw new LedgerError("rate must be greater than 0 and at most 100", 400);
  }

  // gross * deemed% * rate% with 4-decimal scaled fixed point
  const amount = (grossAmount * deemed * rate) / 1_000_000_000_000n;

  const counterpartDob = body?.counterpartDob ? body.counterpartDob : null;
  if (counterpartDob && !isValidDateStr(counterpartDob)) throw new LedgerError("Invalid counterpartDob", 400);
  const documentDate = body?.documentDate ? body.documentDate : null;
  if (documentDate && !isValidDateStr(documentDate)) throw new LedgerError("Invalid documentDate", 400);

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
  const label = LABEL[taxKind];
  const objLabel = taxObject || taxObjectCode;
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
    const net = grossAmount - amount;
    lines.push({ accountId: expenseAccountId, debit: fmt(grossAmount) });
    lines.push({ accountId: taxAccount.id, credit: fmt(amount) });
    if (net > 0n) lines.push({ accountId: bank.account_id, credit: fmt(net) });
    memo = `${label} dipotong ${counterpartName} - ${objLabel}`;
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
    const received = grossAmount - amount;
    if (received > 0n) lines.push({ accountId: bank.account_id, debit: fmt(received) });
    lines.push({ accountId: prepaid.id, debit: fmt(amount) });
    lines.push({ accountId: revenueAccountId, credit: fmt(grossAmount) });
    memo = `${label} dipotong pihak lain ${counterpartName} - ${objLabel}`;
  }

  const number = await nextNumber(db, ctx.companyId, NUMBER_PREFIX[taxKind], "pph21_withholdings", undefined, ctx.userId);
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
    `INSERT INTO pph21_withholdings
       (id, company_id, number, date, tax_kind, type, counterpart_name, counterpart_tin,
        counterpart_country, counterpart_address, counterpart_dob, counterpart_birth_city,
        counterpart_passport, counterpart_kitas, counterpart_receipt_number, status_tax_exemption,
        tax_certificate, tax_object_code, tax_object, gross_amount, deemed, rate, amount,
        document_type, document_number, document_date, contact_id, expense_account_id,
        revenue_account_id, bank_account_id, journal_id, note, branch_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33)`,
    [
      id, ctx.companyId, number, date, taxKind, type, counterpartName,
      optionalStr(body?.counterpartTin, 30),
      optionalStr(body?.counterpartCountry, 3) || "IDN",
      optionalStr(body?.counterpartAddress, 300),
      counterpartDob,
      optionalStr(body?.counterpartBirthCity, 100),
      optionalStr(body?.counterpartPassport, 30),
      optionalStr(body?.counterpartKitas, 30),
      optionalStr(body?.counterpartReceiptNumber, 30),
      optionalStr(body?.statusTaxExemption, 30),
      optionalStr(body?.taxCertificate, 30) || "N/A",
      taxObjectCode,
      optionalStr(taxObject, 200),
      fmt(grossAmount), fmt(deemed), fmt(rate), fmt(amount),
      optionalStr(body?.documentType, 40) || "CommercialInvoice",
      optionalStr(body?.documentNumber, 60),
      documentDate,
      contactId, expenseAccountId, revenueAccountId, bank.id, journal.id,
      typeof body?.note === "string" ? body.note : "", branchId,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "pph21_withholding",
    entityId: id,
    detail: { number, journal: journal.number, taxKind, type, grossAmount: fmt(grossAmount), amount: fmt(amount) },
  });
  return toJson(await getRow(db, ctx.companyId, id));
}

export async function voidPph21Withholding(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const cur = await getRow(db, ctx.companyId, id);
  if (cur.status === "VOID") throw new LedgerError("PPh 21/26 withholding already voided", 409);
  const j = await db.query<{ date: string | Date }>(
    `SELECT date FROM journals WHERE id = $1 AND company_id = $2`,
    [cur.journal_id, ctx.companyId],
  );
  const date = j.rows[0] ? dateOnly(j.rows[0].date) ?? undefined : undefined;
  const rev = await reverseJournal(db, ctx.companyId, cur.journal_id, {
    userId: ctx.userId,
    date,
    memo: `Reversal of PPh 21/26 withholding ${cur.number}`,
  });
  await db.query(
    `UPDATE pph21_withholdings SET status = 'VOID', void_journal_id = $1 WHERE id = $2 AND company_id = $3`,
    [rev.id, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "pph21_withholding",
    entityId: id,
    detail: { number: cur.number, reversal: rev.number },
  });
  return toJson(await getRow(db, ctx.companyId, id));
}

// Rekap SPT Masa PPh 21/26 non-pegawai per bupot.
export async function pph21NonemployeeReturn(db: Queryable, companyId: string, month?: string) {
  const m = month && month !== "" ? month : new Date().toISOString().slice(0, 7);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(m)) throw new LedgerError("month must be YYYY-MM", 400);
  const r = await db.query<Row>(
    `${SELECT_BASE} WHERE w.company_id = $1 AND w.status = 'POSTED' AND to_char(w.date,'YYYY-MM') = $2
      ORDER BY w.date, w.number`,
    [companyId, m],
  );
  let gross = 0n;
  let amount = 0n;
  const byKind: Record<string, { count: number; grossAmount: bigint; amount: bigint }> = {
    PPH_21: { count: 0, grossAmount: 0n, amount: 0n },
    PPH_26: { count: 0, grossAmount: 0n, amount: 0n },
  };
  const rows = r.rows.map((row) => {
    const g = dec(row.gross_amount);
    const a = dec(row.amount);
    gross += g;
    amount += a;
    byKind[row.tax_kind].count++;
    byKind[row.tax_kind].grossAmount += g;
    byKind[row.tax_kind].amount += a;
    return toJson(row);
  });
  return {
    month: m,
    rows,
    totals: {
      pph21: { count: byKind.PPH_21.count, grossAmount: fmt(byKind.PPH_21.grossAmount), amount: fmt(byKind.PPH_21.amount) },
      pph26: { count: byKind.PPH_26.count, grossAmount: fmt(byKind.PPH_26.grossAmount), amount: fmt(byKind.PPH_26.amount) },
      count: rows.length,
      grossAmount: fmt(gross),
      amount: fmt(amount),
    },
  };
}

export async function pph21NonemployeeReturnCsv(db: Queryable, companyId: string, month?: string) {
  const rep = await pph21NonemployeeReturn(db, companyId, month);
  return {
    filename: `pph21-26-nonpegawai-${rep.month}.csv`,
    header: [
      "Bulan", "Jenis PPh", "Nomor Bukti Potong", "Tanggal", "NPWP/NIK", "Nama",
      "Kode Objek Pajak", "Objek Pajak", "Bruto", "Penghitungan (%)", "Dasar Pemotongan", "Tarif (%)", "PPh 21/26",
    ],
    rows: rep.rows.map((row) => {
      const base = (dec(row.grossAmount) * dec(row.deemed) + 500_000n) / 1_000_000n;
      return [
        rep.month,
        row.taxKind === "PPH_26" ? "PPh 26" : "PPh 21",
        row.number,
        row.date ?? "",
        row.counterpartTin,
        row.counterpartName,
        row.taxObjectCode,
        row.taxObject,
        row.grossAmount,
        row.deemed,
        fmt(base),
        row.rate,
        row.amount,
      ];
    }),
  };
}
