import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber, postJournal } from "../ledger.js";
import { isValidEmail, MailerError, sendMail } from "../mailer.js";
import { assertModuleEnabled, getModulePreferenceValue, getModulePreferenceValues } from "./module-preferences.service.js";
import { getSettings } from "./settings.service.js";
import { parseBranchFilter, resolveTaxBranchId } from "./tax-branch.js";

const KINDS = ["PPN_OUT", "PPN_IN", "PPH21", "PPH23", "PPH_FINAL", "PPH_15", "PPH_22", "PPH_24", "PPH_4_2", "PPNBM", "PPH26", "BEA_METERAI"] as const;
type TaxKind = (typeof KINDS)[number];

const DEFAULT_TAX: { code: string; name: string; kind: TaxKind; rate: string; account: string }[] = [
  { code: "PPN-OUT", name: "PPN Keluaran", kind: "PPN_OUT", rate: "11", account: "2110" },
  { code: "PPN-IN", name: "PPN Masukan", kind: "PPN_IN", rate: "11", account: "1150" },
  { code: "PPH21", name: "PPh 21", kind: "PPH21", rate: "0", account: "2200" },
  { code: "PPH23", name: "PPh 23", kind: "PPH23", rate: "2", account: "2200" },
  { code: "PPH-FINAL", name: "PPh Final", kind: "PPH_FINAL", rate: "0", account: "2200" },
  { code: "PPH15", name: "PPh 15", kind: "PPH_15", rate: "0", account: "2200" },
  { code: "PPH22", name: "PPh 22", kind: "PPH_22", rate: "0", account: "2200" },
  { code: "PPH24", name: "PPh 24", kind: "PPH_24", rate: "0", account: "2200" },
  { code: "PPH4-2", name: "PPh 4 ayat 2", kind: "PPH_4_2", rate: "0", account: "2200" },
  { code: "PPNBM", name: "PPNBM", kind: "PPNBM", rate: "0", account: "2200" },
  { code: "PPH26", name: "PPh 26", kind: "PPH26", rate: "20", account: "2200" },
  { code: "BEA-METERAI", name: "Bea Meterai", kind: "BEA_METERAI", rate: "0", account: "2200" },
];

const DEFAULT_ACCOUNT: Record<TaxKind, string> = {
  PPN_OUT: "2110",
  PPN_IN: "1150",
  PPH21: "2200",
  PPH23: "2200",
  PPH_FINAL: "2200",
  PPH_15: "2200",
  PPH_22: "2200",
  PPH_24: "2200",
  PPH_4_2: "2200",
  PPNBM: "2200",
  PPH26: "2200",
  BEA_METERAI: "2200",
};

function defaultTaxAccountCode(kind: TaxKind, pref: Record<string, unknown>): string {
  if (kind === "PPN_OUT") return String(pref.vatOutputAccount || DEFAULT_ACCOUNT.PPN_OUT);
  if (kind === "PPN_IN") return String(pref.vatInputAccount || DEFAULT_ACCOUNT.PPN_IN);
  return String(pref.pphPayableAccount || DEFAULT_ACCOUNT[kind]);
}

async function accountByCode(db: Queryable, companyId: string, code: string): Promise<{ id: string; code: string }> {
  const r = await db.query<{ id: string; code: string }>(
    `SELECT id, code FROM accounts WHERE company_id = $1 AND code = $2`,
    [companyId, code],
  );
  if (!r.rows.length) throw new LedgerError(`Account code not found: ${code}`, 400);
  return r.rows[0];
}

function validRate(v: unknown): bigint {
  const n = dec(v as string | number);
  if (n < 0n || n > dec("100")) throw new LedgerError("Tax rate must be between 0 and 100", 400);
  return n;
}

async function ensureSeeded(db: Queryable, companyId: string): Promise<void> {
  const cnt = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM taxes WHERE company_id = $1`, [companyId]);
  if ((cnt.rows[0]?.n ?? 0) > 0) return;
  const pref = await getModulePreferenceValues(db, companyId, "tax");
  for (const t of DEFAULT_TAX) {
    const code = defaultTaxAccountCode(t.kind, pref);
    const acc = await accountByCode(db, companyId, code);
    await db.query(
      `INSERT INTO taxes (id, company_id, code, name, kind, rate, account_id, sales_account_id, purchase_account_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (company_id, code) DO NOTHING`,
      [
        randomUUID(),
        companyId,
        t.code,
        t.name,
        t.kind,
        t.rate,
        acc.id,
        t.kind === "PPN_OUT" ? acc.id : null,
        t.kind === "PPN_IN" ? acc.id : null,
      ],
    );
  }
}

type TaxRow = {
  id: string;
  code: string;
  name: string;
  kind: string;
  rate: string;
  account_id: string;
  sales_account_id: string | null;
  purchase_account_id: string | null;
  is_active: boolean;
};

const TAX_SELECT = `SELECT t.id, t.code, t.name, t.kind, t.rate, t.account_id, t.sales_account_id,
                          t.purchase_account_id, t.is_active,
                          a.code AS account_code, sa.code AS sales_account_code, pa.code AS purchase_account_code
                     FROM taxes t
                     LEFT JOIN accounts a ON a.id = t.account_id
                     LEFT JOIN accounts sa ON sa.id = t.sales_account_id
                     LEFT JOIN accounts pa ON pa.id = t.purchase_account_id`;

function rowToJson(row: TaxRow & { account_code?: string; sales_account_code?: string; purchase_account_code?: string }) {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    kind: row.kind,
    rate: fmt(dec(row.rate)),
    account_id: row.account_id,
    account_code: row.account_code ?? "",
    sales_account_id: row.sales_account_id,
    sales_account_code: row.sales_account_code ?? "",
    purchase_account_id: row.purchase_account_id,
    purchase_account_code: row.purchase_account_code ?? "",
    is_active: Boolean(row.is_active),
  };
}

async function assertAccount(db: Queryable, companyId: string, accountId: string): Promise<string> {
  const chk = await db.query(`SELECT 1 FROM accounts WHERE id = $1 AND company_id = $2`, [accountId, companyId]);
  if (!chk.rows.length) throw new LedgerError("Account not found", 400);
  return accountId;
}

/** Akun pajak untuk transaksi: akun penjualan/pembelian master, fallback akun utama. */
export async function resolveTaxAccount(
  db: Queryable,
  companyId: string,
  taxId: string,
  direction: "SALES" | "PURCHASE",
): Promise<string> {
  const r = await db.query<{ account_id: string; sales_account_id: string | null; purchase_account_id: string | null }>(
    `SELECT account_id, sales_account_id, purchase_account_id FROM taxes WHERE id = $1 AND company_id = $2`,
    [taxId, companyId],
  );
  const row = r.rows[0];
  if (!row) throw new LedgerError("Tax not found", 404);
  return (direction === "SALES" ? row.sales_account_id : row.purchase_account_id) ?? row.account_id;
}

// Tarif pajak (bigint 4 desimal) dari master pajak. F222: bila `onDate` (YYYY-MM-DD) diberikan,
// pakai tarif riwayat terbaru yang `effective_from <= onDate`; fallback ke tarif master.
export async function getTaxRate(db: Queryable, companyId: string, taxId: string, onDate?: string): Promise<bigint> {
  const r = await db.query<{ rate: string }>(
    `SELECT rate FROM taxes WHERE id = $1 AND company_id = $2`,
    [taxId, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Tax not found", 404);
  if (onDate) {
    const h = await db.query<{ rate: string }>(
      `SELECT rate FROM tax_rates
        WHERE company_id = $1 AND tax_id = $2 AND effective_from <= $3::date
        ORDER BY effective_from DESC LIMIT 1`,
      [companyId, taxId, onDate],
    );
    if (h.rows[0]) return dec(h.rows[0].rate);
  }
  return dec(r.rows[0].rate);
}

function validEffectiveDate(v: unknown): string {
  const s = String(v ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) {
    throw new LedgerError("effectiveFrom must be YYYY-MM-DD", 400);
  }
  return s;
}

export async function listTaxRates(db: Queryable, companyId: string, taxId: string) {
  const t = await db.query<{ rate: string }>(`SELECT rate FROM taxes WHERE id = $1 AND company_id = $2`, [taxId, companyId]);
  if (!t.rows.length) throw new LedgerError("Tax not found", 404);
  const r = await db.query<{ id: string; effective_from: string | Date; rate: string }>(
    `SELECT id, effective_from, rate FROM tax_rates WHERE company_id = $1 AND tax_id = $2 ORDER BY effective_from DESC`,
    [companyId, taxId],
  );
  return {
    taxId,
    currentRate: fmt(dec(t.rows[0].rate)),
    data: r.rows.map((x) => ({
      id: x.id,
      effectiveFrom: x.effective_from instanceof Date ? x.effective_from.toISOString().slice(0, 10) : String(x.effective_from).slice(0, 10),
      rate: fmt(dec(x.rate)),
    })),
  };
}

export async function upsertTaxRate(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  taxId: string,
  body: { effectiveFrom?: string; rate?: string | number },
) {
  await assertModuleEnabled(db, ctx.companyId, "tax");
  const t = await db.query(`SELECT 1 FROM taxes WHERE id = $1 AND company_id = $2`, [taxId, ctx.companyId]);
  if (!t.rows.length) throw new LedgerError("Tax not found", 404);
  const effectiveFrom = validEffectiveDate(body?.effectiveFrom);
  const rate = validRate(body?.rate);
  const id = randomUUID();
  await db.query(
    `INSERT INTO tax_rates (id, company_id, tax_id, effective_from, rate)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (tax_id, effective_from) DO UPDATE SET rate = EXCLUDED.rate
     RETURNING id`,
    [id, ctx.companyId, taxId, effectiveFrom, fmt(rate)],
  );
  const row = await db.query<{ id: string }>(
    `SELECT id FROM tax_rates WHERE tax_id = $1 AND effective_from = $2`,
    [taxId, effectiveFrom],
  );
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "UPSERT", entity: "tax_rate", entityId: row.rows[0]?.id ?? id, detail: { taxId, effectiveFrom, rate: fmt(rate) } });
  return { id: row.rows[0]?.id ?? id, taxId, effectiveFrom, rate: fmt(rate) };
}

export async function deleteTaxRate(db: Queryable, ctx: { companyId: string; userId: string }, taxId: string, rateId: string) {
  const r = await db.query(`DELETE FROM tax_rates WHERE id = $1 AND tax_id = $2 AND company_id = $3 RETURNING id`, [rateId, taxId, ctx.companyId]);
  if (!r.rows.length) throw new LedgerError("Tax rate not found", 404);
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "DELETE", entity: "tax_rate", entityId: rateId, detail: { taxId } });
  return { deleted: true, id: rateId };
}

// DPP × tarif% dengan pembulatan ke 0,0001 (bigint berskala 4 desimal).
export function taxFromRate(base: bigint, rate: bigint): bigint {
  if (base <= 0n || rate <= 0n) return 0n;
  return (base * rate + 500000n) / 1000000n;
}

// Pajak terkonfigurasi: bila preferensi `tax.dppFactor` = "11/12" dan tarif 12%,
// DPP Nilai Lain = 11/12 × dasar, PPN = 12% × DPP (efektif 11% dari dasar).
export async function taxFromRateConfigured(
  db: Queryable,
  companyId: string,
  base: bigint,
  rate: bigint,
): Promise<bigint> {
  if (base <= 0n || rate <= 0n) return 0n;
  if (rate === dec("12")) {
    const factor = String(await getModulePreferenceValue(db, companyId, "tax", "dppFactor"));
    if (factor === "11/12") {
      const dpp = (base * 11n + 6n) / 12n;
      return taxFromRate(dpp, rate);
    }
  }
  return taxFromRate(base, rate);
}

// Pajak default faktur dari pajak default item: hanya dipakai bila SEMUA baris
// barang punya pajak default yang sama. Campuran item berpajak berbeda atau item
// berpajak dengan baris tanpa item → 400 minta taxId eksplisit.
export async function defaultItemTaxId(
  db: Queryable,
  companyId: string,
  itemIds: (string | null | undefined)[],
  direction: "SALES" | "PURCHASE",
): Promise<string | null> {
  const ids = [...new Set(itemIds.filter((x): x is string => !!x))];
  if (!ids.length) return null;
  const column = direction === "SALES" ? "sales_tax_id" : "purchase_tax_id";
  const params: unknown[] = [companyId, ...ids];
  const placeholders = ids.map((_, i) => `$${i + 2}`).join(",");
  const r = await db.query<{ tax_id: string | null }>(
    `SELECT ${column} AS tax_id FROM items WHERE company_id = $1 AND id IN (${placeholders})`,
    params,
  );
  const taxIds = new Set(r.rows.map((x) => x.tax_id));
  if (taxIds.size === 0 || (taxIds.size === 1 && taxIds.has(null))) return null;
  const noItemLines = itemIds.some((x) => !x);
  if (taxIds.size > 1 || taxIds.has(null) || noItemLines || r.rows.length !== ids.length) {
    throw new LedgerError(
      direction === "SALES"
        ? "Items have different sales tax; specify taxId"
        : "Items have different purchase tax; specify taxId",
      400,
    );
  }
  return [...taxIds][0] ?? null;
}

export async function listTaxes(db: Queryable, companyId: string) {
  await ensureSeeded(db, companyId);
  const r = await db.query<TaxRow>(`${TAX_SELECT} WHERE t.company_id = $1 ORDER BY t.code`, [companyId]);
  return { data: r.rows.map(rowToJson) };
}

export async function createTax(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    code?: string;
    name?: string;
    kind?: string;
    rate?: string | number;
    accountId?: string;
    salesAccountId?: string | null;
    purchaseAccountId?: string | null;
  },
) {
  await assertModuleEnabled(db, ctx.companyId, "tax");

  await ensureSeeded(db, ctx.companyId);
  if (!body?.code || !body?.name || !body?.kind) throw new LedgerError("code, name and kind required", 400);
  if (!KINDS.includes(body.kind as TaxKind)) throw new LedgerError("Invalid tax kind", 400);
  const rate = validRate(body.rate ?? "0");
  const exists = await db.query(`SELECT 1 FROM taxes WHERE company_id = $1 AND code = $2`, [ctx.companyId, body.code]);
  if (exists.rows.length) throw new LedgerError("Tax code already exists", 400);
  const taxPref = await getModulePreferenceValues(db, ctx.companyId, "tax");
  const kind = body.kind as TaxKind;
  let accountId = body.accountId;
  if (!accountId) accountId = (await accountByCode(db, ctx.companyId, defaultTaxAccountCode(kind, taxPref))).id;
  else await assertAccount(db, ctx.companyId, accountId);
  const salesAccountId = body.salesAccountId
    ? await assertAccount(db, ctx.companyId, body.salesAccountId)
    : kind === "PPN_OUT" ? accountId : null;
  const purchaseAccountId = body.purchaseAccountId
    ? await assertAccount(db, ctx.companyId, body.purchaseAccountId)
    : kind === "PPN_IN" ? accountId : null;
  const id = randomUUID();
  await db.query(
    `INSERT INTO taxes (id, company_id, code, name, kind, rate, account_id, sales_account_id, purchase_account_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [id, ctx.companyId, body.code, body.name, body.kind, fmt(rate), accountId, salesAccountId, purchaseAccountId],
  );
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "CREATE", entity: "tax", entityId: id, detail: { code: body.code } });
  return (await listTaxes(db, ctx.companyId)).data.find((t) => t.id === id);
}

export async function updateTax(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: {
    name?: string;
    rate?: string | number;
    isActive?: boolean;
    salesAccountId?: string | null;
    purchaseAccountId?: string | null;
  },
) {
  const cur = await db.query<{
    name: string;
    rate: string;
    is_active: boolean;
    sales_account_id: string | null;
    purchase_account_id: string | null;
  }>(
    `SELECT name, rate, is_active, sales_account_id, purchase_account_id FROM taxes WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const row = cur.rows[0];
  if (!row) throw new LedgerError("Tax not found", 404);
  const name = body.name ?? row.name;
  const rate = body.rate !== undefined ? validRate(body.rate) : dec(row.rate);
  const isActive = body.isActive === undefined ? row.is_active : body.isActive;
  const salesAccountId =
    body.salesAccountId === undefined
      ? row.sales_account_id
      : body.salesAccountId
        ? await assertAccount(db, ctx.companyId, body.salesAccountId)
        : null;
  const purchaseAccountId =
    body.purchaseAccountId === undefined
      ? row.purchase_account_id
      : body.purchaseAccountId
        ? await assertAccount(db, ctx.companyId, body.purchaseAccountId)
        : null;
  await db.query(
    `UPDATE taxes SET name = $1, rate = $2, is_active = $3, sales_account_id = $4, purchase_account_id = $5
      WHERE id = $6 AND company_id = $7`,
    [name, fmt(rate), isActive, salesAccountId, purchaseAccountId, id, ctx.companyId],
  );
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "UPDATE", entity: "tax", entityId: id, detail: { name } });
  const r = await db.query<TaxRow>(`${TAX_SELECT} WHERE t.id = $1 AND t.company_id = $2`, [id, ctx.companyId]);
  return rowToJson(r.rows[0]);
}

export async function deleteTax(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const cur = await db.query<{ code: string }>(`SELECT code FROM taxes WHERE id = $1 AND company_id = $2`, [
    id,
    ctx.companyId,
  ]);
  if (!cur.rows.length) throw new LedgerError("Tax not found", 404);
  await db.query(`DELETE FROM taxes WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "DELETE",
    entity: "tax",
    entityId: id,
    detail: { code: cur.rows[0].code },
  });
  return { deleted: true, id };
}

// ------------------------------------------------------------ serials

export const SERIAL_KINDS = ["MAIN", "BACKUP"] as const;
export const SERIAL_FORMATS = ["LEGACY", "CORETAX"] as const;
const LEGACY_MAX = 99_999_999;
const CORETAX_MAX = 99_999_999_999;

function formatNsnpNumber(format: string, prefix: string, year: number, seq: number, transactionCode = "04", statusCode = "00"): string {
  if (format === "CORETAX") {
    const yy = String((((year % 100) + 100) % 100)).padStart(2, "0");
    // PER-11/PJ/2025: 2 digit kode transaksi + 2 digit kode status + 2 digit tahun + 11 digit nomor urut
    return `${transactionCode}${statusCode}${yy}${String(seq).padStart(11, "0")}`;
  }
  return `${prefix}-${year}-${String(seq).padStart(8, "0")}`;
}

export async function listSerials(db: Queryable, companyId: string) {
  const r = await db.query(
    `SELECT id, prefix, year, start_no, end_no, next_no, kind, format, created_at
       FROM tax_invoice_serials WHERE company_id = $1 ORDER BY year DESC, prefix, format DESC, kind`,
    [companyId],
  );
  return { data: r.rows };
}

export async function createSerial(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { prefix?: string; year?: number; startNo?: number; endNo?: number; kind?: string; format?: string },
) {
  await assertModuleEnabled(db, ctx.companyId, "tax");

  if (!body?.prefix) throw new LedgerError("prefix required", 400);
  const kind = body.kind ? String(body.kind) : "MAIN";
  if (!(SERIAL_KINDS as readonly string[]).includes(kind)) throw new LedgerError("Invalid serial kind", 400);
  const format = body.format ? String(body.format) : "LEGACY";
  if (!(SERIAL_FORMATS as readonly string[]).includes(format)) throw new LedgerError("Invalid serial format", 400);
  const year = Number(body.year);
  const startNo = Number(body.startNo);
  const endNo = Number(body.endNo);
  if (!Number.isInteger(year) || !Number.isInteger(startNo) || !Number.isInteger(endNo)) {
    throw new LedgerError("year, startNo and endNo must be integers", 400);
  }
  if (startNo < 1) throw new LedgerError("Serial numbers must be positive", 400);
  const max = format === "CORETAX" ? CORETAX_MAX : LEGACY_MAX;
  if (endNo > max) throw new LedgerError(`Serial number must be between 1 and ${max}`, 400);
  if (startNo > endNo) throw new LedgerError("startNo must be <= endNo", 400);
  const overlap = await db.query(
    `SELECT 1 FROM tax_invoice_serials
      WHERE company_id = $1 AND prefix = $2 AND year = $3 AND kind = $4 AND format = $5
        AND NOT (end_no < $6 OR start_no > $7) LIMIT 1`,
    [ctx.companyId, body.prefix, year, kind, format, startNo, endNo],
  );
  if (overlap.rows.length) throw new LedgerError("Serial range overlaps", 400);
  const id = randomUUID();
  await db.query(
    `INSERT INTO tax_invoice_serials (id, company_id, prefix, year, start_no, end_no, next_no, kind, format)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [id, ctx.companyId, body.prefix, year, startNo, endNo, startNo, kind, format],
  );
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "CREATE", entity: "tax_invoice_serial", entityId: id, detail: { prefix: body.prefix, year, kind, format } });
  return { id, prefix: body.prefix, year, start_no: startNo, end_no: endNo, next_no: startNo, kind, format };
}

export async function listUnusedSerialNumbers(
  db: Queryable,
  companyId: string,
  q: { year?: string; prefix?: string; format?: string; limit?: string } = {},
) {
  await assertModuleEnabled(db, companyId, "tax");
  const where = ["company_id = $1", "next_no <= end_no"];
  const params: unknown[] = [companyId];
  if (q.year && q.year !== "") {
    const y = Number(q.year);
    if (!Number.isInteger(y)) throw new LedgerError("year must be an integer", 400);
    params.push(y);
    where.push(`year = $${params.length}`);
  }
  if (q.prefix && q.prefix !== "") {
    params.push(q.prefix);
    where.push(`prefix = $${params.length}`);
  }
  if (q.format && q.format !== "") {
    if (!(SERIAL_FORMATS as readonly string[]).includes(q.format)) throw new LedgerError("Invalid serial format", 400);
    params.push(q.format);
    where.push(`format = $${params.length}`);
  }
  let limit = 200;
  if (q.limit !== undefined && q.limit !== "") {
    limit = Number(q.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new LedgerError("limit must be between 1 and 1000", 400);
  }
  const r = await db.query<{
    id: string; prefix: string; year: number; next_no: number; end_no: number; kind: string; format: string;
  }>(
    `SELECT id, prefix, year, next_no, end_no, kind, format FROM tax_invoice_serials
      WHERE ${where.join(" AND ")} ORDER BY format DESC, year, prefix, next_no`,
    params,
  );
  const data: {
    serialId: string; prefix: string; year: number; kind: string; format: string; seq: number; taxInvoiceNo: string;
  }[] = [];
  let remaining = 0;
  for (const s of r.rows) {
    remaining += s.end_no - s.next_no + 1;
    if (data.length >= limit) continue;
    const left = s.end_no - s.next_no + 1;
    const take = Math.min(left, limit - data.length);
    for (let i = 0; i < take; i++) {
      const seq = s.next_no + i;
      data.push({
        serialId: s.id, prefix: s.prefix, year: s.year, kind: s.kind, format: s.format, seq,
        taxInvoiceNo: formatNsnpNumber(s.format, s.prefix, s.year, seq),
      });
    }
  }
  return { data, totals: { serials: r.rows.length, remaining, returned: data.length } };
}

// ------------------------------------------------------------ invoices

function dateIso(v: string | Date | null): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) {
    const m = String(v.getMonth() + 1).padStart(2, "0");
    const d = String(v.getDate()).padStart(2, "0");
    return `${v.getFullYear()}-${m}-${d}`;
  }
  return String(v).slice(0, 10);
}

export async function createTaxInvoice(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    date?: string;
    direction?: string;
    partnerName?: string;
    dpp?: string | number;
    ppn?: string | number;
    ppnbm?: string | number;
    description?: string;
    salesInvoiceId?: string;
    prefix?: string;
    partnerNpwp?: string;
    partnerAddress?: string;
    transactionCode?: string;
    creditable?: boolean;
    format?: string;
    purchaseInvoiceId?: string;
    taxInvoiceNo?: string;
    branchId?: string | null;
    downPaymentId?: string;
    downPaymentTaxInvoiceId?: string;
  },
) {
  await assertModuleEnabled(db, ctx.companyId, "tax");
  const branchId = await resolveTaxBranchId(db, ctx.companyId, body?.branchId);

  if (!body?.date || !body?.direction || !body?.partnerName) {
    throw new LedgerError("date, direction and partnerName required", 400);
  }
  if (body.direction !== "OUT" && body.direction !== "IN") throw new LedgerError("Invalid direction", 400);
  const transactionCode = body.transactionCode || "04";
  if (!/^\d{2}$/.test(transactionCode)) throw new LedgerError("transactionCode must be 2 digits", 400);
  if (body.creditable !== undefined && typeof body.creditable !== "boolean") {
    throw new LedgerError("creditable must be a boolean", 400);
  }
  if (body.format !== undefined && body.format !== "" && !(SERIAL_FORMATS as readonly string[]).includes(String(body.format))) {
    throw new LedgerError("Invalid serial format", 400);
  }
  const creditable = body.creditable ?? true;
  const partnerNpwp = body.partnerNpwp ?? "";
  const date = String(body.date).slice(0, 10);
  const year = Number(date.slice(0, 4));
  const prefix = body.prefix || "FP";

  let dpp = dec(body.dpp ?? "0");
  let ppn = dec(body.ppn ?? "0");
  const ppnbm = body.ppnbm === undefined || body.ppnbm === null || body.ppnbm === ""
    ? 0n
    : dec(body.ppnbm);
  let salesInvoiceId: string | null = null;
  let purchaseInvoiceId: string | null = null;
  let isDownPayment = false;
  let downPaymentId: string | null = null;
  let downPaymentTaxInvoiceId: string | null = null;

  // F207: faktur pajak masukan dapat ditautkan ke faktur pembelian (DPP/PPN otomatis dari PI).
  if (body.purchaseInvoiceId) {
    if (body.direction !== "IN") throw new LedgerError("purchaseInvoiceId only allowed for IN direction", 400);
    const pi = await db.query<{ id: string; date: string; supplier_name: string; tax_amount: string; total: string; status: string }>(
      `SELECT id, date, supplier_name, tax_amount, total, status FROM purchase_invoices WHERE id = $1 AND company_id = $2`,
      [body.purchaseInvoiceId, ctx.companyId],
    );
    const prow = pi.rows[0];
    if (!prow) throw new LedgerError("Purchase invoice not found", 404);
    if (prow.status === "VOID") throw new LedgerError("Purchase invoice is void", 400);
    const dup = await db.query(
      `SELECT 1 FROM tax_invoices WHERE company_id = $1 AND purchase_invoice_id = $2 AND status = 'POSTED' LIMIT 1`,
      [ctx.companyId, prow.id],
    );
    if (dup.rows[0]) throw new LedgerError("Purchase invoice already linked to a tax invoice", 409);
    if (!body.taxInvoiceNo || String(body.taxInvoiceNo).trim() === "") {
      throw new LedgerError("taxInvoiceNo required for purchase invoice link", 400);
    }
    purchaseInvoiceId = prow.id;
    const autoDpp = body.dpp === undefined || body.dpp === null || body.dpp === "";
    const autoPpn = body.ppn === undefined || body.ppn === null || body.ppn === "";
    if (autoDpp) dpp = dec(prow.total);
    if (autoPpn) ppn = dec(prow.tax_amount);
  }

  if (body.salesInvoiceId) {
    const inv = await db.query<{ id: string; total: string; tax_amount: string }>(
      `SELECT id, total, tax_amount FROM sales_invoices WHERE id = $1 AND company_id = $2`,
      [body.salesInvoiceId, ctx.companyId],
    );
    const row = inv.rows[0];
    if (!row) throw new LedgerError("Sales invoice not found", 404);
    salesInvoiceId = row.id;
    const autoDpp = body.dpp === undefined || body.dpp === null || body.dpp === "";
    const autoPpn = body.ppn === undefined || body.ppn === null || body.ppn === "";
    if (autoDpp) {
      const factor = autoPpn
        ? String(await getModulePreferenceValue(db, ctx.companyId, "tax", "dppFactor"))
        : "1";
      if (factor === "11/12") {
        // DPP = 11/12 x nilai dasar (total - PPN), PPN = 12% x DPP; skala 4 desimal.
        const base = dec(row.total) - dec(row.tax_amount);
        const adjusted = base > 0n ? (base * 11n + 6n) / 12n : 0n;
        dpp = adjusted;
        if (autoPpn) ppn = (adjusted * 12n + 50n) / 100n;
      } else {
        dpp = dec(row.total);
        if (autoPpn) ppn = dec(row.tax_amount);
      }
    } else if (autoPpn) {
      ppn = dec(row.tax_amount);
    }
  }

  // F223: faktur pajak atas uang muka (DP) — DPP/PPN otomatis dari DP (amount = DPP, tax_amount = PPN).
  if (body.downPaymentId) {
    if (body.downPaymentTaxInvoiceId) throw new LedgerError("downPaymentId and downPaymentTaxInvoiceId are mutually exclusive", 400);
    const dpTable = body.direction === "OUT" ? "sales_down_payments" : "purchase_down_payments";
    const dp = await db.query<{ id: string; amount: string; tax_amount: string; status: string }>(
      `SELECT id, amount, tax_amount, status FROM ${dpTable} WHERE id = $1 AND company_id = $2`,
      [body.downPaymentId, ctx.companyId],
    );
    const drow = dp.rows[0];
    if (!drow) throw new LedgerError("Down payment not found", 404);
    if (drow.status !== "POSTED") throw new LedgerError("Down payment is not POSTED", 400);
    const dup = await db.query(
      `SELECT 1 FROM tax_invoices WHERE company_id = $1 AND down_payment_id = $2 AND is_down_payment = true AND status = 'POSTED' LIMIT 1`,
      [ctx.companyId, drow.id],
    );
    if (dup.rows[0]) throw new LedgerError("Down payment already linked to a tax invoice", 409);
    isDownPayment = true;
    downPaymentId = drow.id;
    const autoDpp = body.dpp === undefined || body.dpp === null || body.dpp === "";
    const autoPpn = body.ppn === undefined || body.ppn === null || body.ppn === "";
    if (autoDpp) dpp = dec(drow.amount);
    if (autoPpn) ppn = dec(drow.tax_amount);
  }

  // F223: faktur pelunasan yang merujuk faktur pajak uang muka.
  if (body.downPaymentTaxInvoiceId) {
    const ref = await db.query<{ id: string; direction: string; status: string; is_down_payment: boolean }>(
      `SELECT id, direction, status, is_down_payment FROM tax_invoices WHERE id = $1 AND company_id = $2`,
      [body.downPaymentTaxInvoiceId, ctx.companyId],
    );
    const rrow = ref.rows[0];
    if (!rrow) throw new LedgerError("Down payment tax invoice not found", 404);
    if (!rrow.is_down_payment) throw new LedgerError("Referenced tax invoice is not a down payment tax invoice", 400);
    if (rrow.direction !== body.direction) throw new LedgerError("Down payment tax invoice direction mismatch", 400);
    if (rrow.status !== "POSTED") throw new LedgerError("Down payment tax invoice is not POSTED", 400);
    const dupRef = await db.query(
      `SELECT 1 FROM tax_invoices WHERE company_id = $1 AND down_payment_tax_invoice_id = $2 AND status = 'POSTED' LIMIT 1`,
      [ctx.companyId, rrow.id],
    );
    if (dupRef.rows[0]) throw new LedgerError("Down payment tax invoice already settled", 409);
    downPaymentTaxInvoiceId = rrow.id;
  }

  if (dpp < 0n || ppn < 0n || ppnbm < 0n) throw new LedgerError("DPP, PPN and PPNBM must be non-negative", 400);
  if (dpp === 0n && ppn === 0n) throw new LedgerError("DPP and PPN cannot both be zero", 400);

  // F227: alamat lawan faktur pajak — eksplisit, atau dari master kontak bila preferensi CUSTOMER.
  let partnerAddress = String(body.partnerAddress ?? "").trim();
  if (!partnerAddress) {
    const ps = await db.query<{ tax_address_source: string }>(
      `SELECT tax_address_source FROM company_settings WHERE company_id = $1`,
      [ctx.companyId],
    );
    if (ps.rows[0]?.tax_address_source === "CUSTOMER") {
      const ct = await db.query<{ address: string }>(
        `SELECT address FROM contacts
          WHERE company_id = $1 AND lower(trim(name)) = lower(trim($2)) AND address <> '' LIMIT 1`,
        [ctx.companyId, String(body.partnerName)],
      );
      partnerAddress = ct.rows[0]?.address ?? "";
    }
  }

  let taxInvoiceNo: string;
  if (body.taxInvoiceNo !== undefined && body.taxInvoiceNo !== null && String(body.taxInvoiceNo).trim() !== "") {
    // F207: NSFP dari lawan (faktur pajak masukan) — tidak memakai blok nomor serial sendiri.
    taxInvoiceNo = String(body.taxInvoiceNo).trim();
    const dupe = await db.query(
      `SELECT 1 FROM tax_invoices WHERE company_id = $1 AND tax_invoice_no = $2 LIMIT 1`,
      [ctx.companyId, taxInvoiceNo],
    );
    if (dupe.rows[0]) throw new LedgerError("Duplicate tax invoice number", 409);
  } else {
    const serial = await db.query<{ id: string; next_no: number; end_no: number; format: string; kind: string }>(
      `SELECT id, next_no, end_no, format, kind FROM tax_invoice_serials
        WHERE company_id = $1 AND prefix = $2 AND year = $3 AND next_no <= end_no
          AND ($4::text IS NULL OR format = $4)
        ORDER BY (format = 'CORETAX') DESC, (kind = 'MAIN') DESC, next_no, created_at LIMIT 1`,
      [ctx.companyId, prefix, year, body.format ? String(body.format) : null],
    );
    const ser = serial.rows[0];
    if (!ser) throw new LedgerError("No tax invoice serial available", 400);

    taxInvoiceNo = formatNsnpNumber(ser.format, prefix, year, ser.next_no, transactionCode, "00");
    await db.query(`UPDATE tax_invoice_serials SET next_no = next_no + 1 WHERE id = $1`, [ser.id]);
  }

  const number = await nextNumber(db, ctx.companyId, "FP", "tax_invoices", undefined, ctx.userId);
  const id = randomUUID();
  await db.query(
    `INSERT INTO tax_invoices
       (id, company_id, number, date, tax_invoice_no, direction, partner_name, dpp, ppn, ppnbm, description, sales_invoice_id, partner_npwp, partner_address, transaction_code, creditable, purchase_invoice_id, branch_id,
        is_down_payment, down_payment_id, down_payment_tax_invoice_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
    [id, ctx.companyId, number, date, taxInvoiceNo, body.direction, body.partnerName, fmt(dpp), fmt(ppn), fmt(ppnbm), body.description ?? "", salesInvoiceId, partnerNpwp, partnerAddress, transactionCode, creditable, purchaseInvoiceId, branchId,
      isDownPayment, downPaymentId, downPaymentTaxInvoiceId],
  );
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "POST", entity: "tax_invoice", entityId: id, detail: { number, taxInvoiceNo, purchaseInvoiceId, downPaymentId, downPaymentTaxInvoiceId } });
  return {
    id,
    number,
    date,
    tax_invoice_no: taxInvoiceNo,
    direction: body.direction,
    partner_name: body.partnerName,
    dpp: fmt(dpp),
    ppn: fmt(ppn),
    ppnbm: fmt(ppnbm),
    description: body.description ?? "",
    sales_invoice_id: salesInvoiceId,
    purchase_invoice_id: purchaseInvoiceId,
    is_down_payment: isDownPayment,
    down_payment_id: downPaymentId,
    down_payment_tax_invoice_id: downPaymentTaxInvoiceId,
    partner_npwp: partnerNpwp,
    partner_address: partnerAddress,
    transaction_code: transactionCode,
    creditable,
    branch_id: branchId,
    status: "POSTED",
    replaces_id: null,
    replacement_seq: 0,
  };
}

// F186: Faktur Pajak Pengganti — terbitkan faktur pengganti dengan NSFP yang sama;
// faktur lama menjadi REPLACED sehingga laporan/e-Faktur hanya memuat versi terbaru.
export async function replaceTaxInvoice(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: {
    date?: string;
    partnerName?: string;
    partnerNpwp?: string;
    partnerAddress?: string;
    dpp?: string | number;
    ppn?: string | number;
    ppnbm?: string | number;
    description?: string;
    transactionCode?: string;
    creditable?: boolean;
  } = {},
) {
  await assertModuleEnabled(db, ctx.companyId, "tax");
  const cur = await db.query<{
    id: string; number: string; date: string; tax_invoice_no: string; direction: string; partner_name: string;
    dpp: string; ppn: string; ppnbm: string; description: string; sales_invoice_id: string | null;
    partner_npwp: string; partner_address: string; transaction_code: string; creditable: boolean; status: string; replacement_seq: number;
    purchase_invoice_id: string | null;
    is_down_payment: boolean; down_payment_id: string | null; down_payment_tax_invoice_id: string | null;
  }>(
    `SELECT id, number, date, tax_invoice_no, direction, partner_name, dpp, ppn, ppnbm, description,
            sales_invoice_id, partner_npwp, partner_address, transaction_code, creditable, status, replacement_seq, purchase_invoice_id,
            is_down_payment, down_payment_id, down_payment_tax_invoice_id
       FROM tax_invoices WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const orig = cur.rows[0];
  if (!orig) throw new LedgerError("Tax invoice not found", 404);
  if (orig.status === "VOID") throw new LedgerError("Cannot replace voided tax invoice", 400);
  if (orig.status === "REPLACED") throw new LedgerError("Tax invoice already replaced", 400);

  const date = body.date === undefined || body.date === null || body.date === "" ? dateIso(orig.date) : String(body.date).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new LedgerError("Invalid date", 400);
  const partnerName = body.partnerName ? String(body.partnerName) : orig.partner_name;
  if (!partnerName) throw new LedgerError("partnerName required", 400);
  const partnerNpwp = body.partnerNpwp === undefined ? orig.partner_npwp : String(body.partnerNpwp);
  const partnerAddress = body.partnerAddress === undefined ? (orig.partner_address ?? "") : String(body.partnerAddress).trim();
  const transactionCode = body.transactionCode ? String(body.transactionCode) : orig.transaction_code || "04";
  if (!/^\d{2}$/.test(transactionCode)) throw new LedgerError("transactionCode must be 2 digits", 400);
  if (body.creditable !== undefined && typeof body.creditable !== "boolean") {
    throw new LedgerError("creditable must be a boolean", 400);
  }
  const creditable = body.creditable ?? orig.creditable;
  const description = body.description === undefined ? orig.description : String(body.description);

  const pick = (v: string | number | undefined, fallback: string) =>
    v === undefined || v === null || v === "" ? dec(fallback) : dec(v);
  const dpp = pick(body.dpp, orig.dpp);
  const ppn = pick(body.ppn, orig.ppn);
  const ppnbm = pick(body.ppnbm, orig.ppnbm);
  if (dpp < 0n || ppn < 0n || ppnbm < 0n) throw new LedgerError("DPP, PPN and PPNBM must be non-negative", 400);
  if (dpp === 0n && ppn === 0n) throw new LedgerError("DPP and PPN cannot both be zero", 400);

  const seq = Number(orig.replacement_seq ?? 0) + 1;
  const newId = randomUUID();
  const number = await nextNumber(db, ctx.companyId, "FP", "tax_invoices", undefined, ctx.userId);

  await db.query(`UPDATE tax_invoices SET status = 'REPLACED' WHERE id = $1 AND company_id = $2`, [orig.id, ctx.companyId]);
  await db.query(
    `INSERT INTO tax_invoices
       (id, company_id, number, date, tax_invoice_no, direction, partner_name, dpp, ppn, ppnbm, description,
        sales_invoice_id, partner_npwp, partner_address, transaction_code, creditable, replaces_id, replacement_seq, purchase_invoice_id,
        is_down_payment, down_payment_id, down_payment_tax_invoice_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`,
    [newId, ctx.companyId, number, date, orig.tax_invoice_no, orig.direction, partnerName, fmt(dpp), fmt(ppn), fmt(ppnbm),
      description, orig.sales_invoice_id, partnerNpwp, partnerAddress, transactionCode, creditable, orig.id, seq, orig.purchase_invoice_id,
      orig.is_down_payment, orig.down_payment_id, orig.down_payment_tax_invoice_id],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "POST", entity: "tax_invoice", entityId: newId,
    detail: { number, taxInvoiceNo: orig.tax_invoice_no, replaces: orig.number, replacementSeq: seq },
  });
  return {
    id: newId,
    number,
    date,
    tax_invoice_no: orig.tax_invoice_no,
    direction: orig.direction,
    partner_name: partnerName,
    dpp: fmt(dpp),
    ppn: fmt(ppn),
    ppnbm: fmt(ppnbm),
    description,
    sales_invoice_id: orig.sales_invoice_id,
    partner_npwp: partnerNpwp,
    partner_address: partnerAddress,
    transaction_code: transactionCode,
    creditable,
    status: "POSTED",
    replaces_id: orig.id,
    replaces_number: orig.number,
    replacement_seq: seq,
    is_down_payment: orig.is_down_payment,
    down_payment_id: orig.down_payment_id,
    down_payment_tax_invoice_id: orig.down_payment_tax_invoice_id,
  };
}

export async function listTaxInvoices(db: Queryable, companyId: string, direction?: string, month?: string) {
  const where = ["t.company_id = $1"];
  const params: unknown[] = [companyId];
  if (direction) { params.push(direction); where.push(`t.direction = $${params.length}`); }
  if (month) { params.push(month); where.push(`to_char(t.date,'YYYY-MM') = $${params.length}`); }
  const r = await db.query<{
    id: string; number: string; date: string; tax_invoice_no: string; direction: string; partner_name: string;
    dpp: string; ppn: string; ppnbm: string; description: string; sales_invoice_id: string | null;
    partner_npwp: string; partner_address: string; transaction_code: string; creditable: boolean; status: string; created_at: string;
    emailed_at: string | null; emailed_to: string | null;
    replaces_id: string | null; replacement_seq: number; replaces_number: string | null;
    purchase_invoice_id: string | null;
    is_down_payment: boolean; down_payment_id: string | null; down_payment_tax_invoice_id: string | null;
    coretax_status: string | null; coretax_reference: string | null; coretax_message: string | null; coretax_submitted_at: string | null;
  }>(
    `SELECT t.id, t.number, t.date, t.tax_invoice_no, t.direction, t.partner_name, t.dpp, t.ppn, t.ppnbm, t.description,
            t.sales_invoice_id, t.partner_npwp, t.partner_address, t.transaction_code, t.creditable, t.status, t.created_at, t.emailed_at, t.emailed_to,
            t.replaces_id, t.replacement_seq, o.number AS replaces_number, t.purchase_invoice_id,
            t.is_down_payment, t.down_payment_id, t.down_payment_tax_invoice_id,
            t.coretax_status, t.coretax_reference, t.coretax_message, t.coretax_submitted_at
       FROM tax_invoices t
       LEFT JOIN tax_invoices o ON o.id = t.replaces_id AND o.company_id = t.company_id
      WHERE ${where.join(" AND ")}
      ORDER BY t.date DESC, t.number DESC`,
    params,
  );
  return {
    data: r.rows.map((row) => ({
      ...row,
      date: dateIso(row.date),
      dpp: fmt(dec(row.dpp)),
      ppn: fmt(dec(row.ppn)),
      ppnbm: fmt(dec(row.ppnbm)),
      coretaxStatus: row.coretax_status ?? "DRAFT",
      coretaxReference: row.coretax_reference ?? "",
      coretaxMessage: row.coretax_message ?? "",
      coretaxSubmittedAt: row.coretax_submitted_at ?? null,
    })),
  };
}

// F211: ambil satu faktur pajak untuk cetak (template TAX_INVOICE).
export async function getTaxInvoice(db: Queryable, companyId: string, id: string) {
  const r = await db.query<{
    id: string; number: string; date: string; tax_invoice_no: string; direction: string; partner_name: string;
    dpp: string; ppn: string; ppnbm: string; description: string; sales_invoice_id: string | null;
    partner_npwp: string; partner_address: string; transaction_code: string; creditable: boolean; status: string;
    replaces_id: string | null; replacement_seq: number; purchase_invoice_id: string | null;
    is_down_payment: boolean; down_payment_id: string | null; down_payment_tax_invoice_id: string | null;
  }>(
    `SELECT id, number, date, tax_invoice_no, direction, partner_name, dpp, ppn, ppnbm, description,
            sales_invoice_id, partner_npwp, partner_address, transaction_code, creditable, status, replaces_id, replacement_seq, purchase_invoice_id,
            is_down_payment, down_payment_id, down_payment_tax_invoice_id
       FROM tax_invoices WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  const row = r.rows[0];
  if (!row) throw new LedgerError("Tax invoice not found", 404);
  return {
    ...row,
    date: dateIso(row.date),
    dpp: fmt(dec(row.dpp)),
    ppn: fmt(dec(row.ppn)),
    ppnbm: fmt(dec(row.ppnbm)),
  };
}

// F207: impor massal faktur pajak masukan (CSV/JSON) memakai NSFP lawan tanpa blok serial sendiri.
function parseCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "", inQ = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQ) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') inQ = false;
      else cur += c;
    } else if (c === '"') inQ = true;
    else if (c === ",") { out.push(cur.trim()); cur = ""; }
    else cur += c;
  }
  out.push(cur.trim());
  return out;
}

const IMPORT_COLUMNS: Record<string, string> = {
  taxinvoiceno: "taxInvoiceNo", nsfp: "taxInvoiceNo", fakturpajak: "taxInvoiceNo",
  date: "date", tanggal: "date",
  partnername: "partnerName", namalawan: "partnerName", supplier: "partnerName",
  partnernpwp: "partnerNpwp", npwp: "partnerNpwp",
  dpp: "dpp", ppn: "ppn",
  transactioncode: "transactionCode", kodetransaksi: "transactionCode",
  creditable: "creditable", dapatdikreditkan: "creditable",
  description: "description", keterangan: "description",
  purchaseinvoiceid: "purchaseInvoiceId", fakturpembelian: "purchaseInvoiceId",
};

function parseImportRows(body: { csv?: string; rows?: Record<string, unknown>[] }): Record<string, unknown>[] {
  if (Array.isArray(body.rows) && body.rows.length) return body.rows;
  const text = typeof body.csv === "string" ? body.csv.replace(/^\uFEFF/, "").trim() : "";
  if (!text) throw new LedgerError("rows or csv required", 400);
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
  if (lines.length < 2) throw new LedgerError("csv must contain header and at least one row", 400);
  const header = parseCsvLine(lines[0]).map((h) => IMPORT_COLUMNS[h.toLowerCase().replace(/[\s_-]/g, "")] ?? "");
  if (!header.includes("taxInvoiceNo")) throw new LedgerError("csv header must include tax_invoice_no", 400);
  return lines.slice(1).map((line) => {
    const cells = parseCsvLine(line);
    const obj: Record<string, unknown> = {};
    header.forEach((key, idx) => { if (key) obj[key] = cells[idx] ?? ""; });
    const cred = obj.creditable;
    if (typeof cred === "string" && cred !== "") {
      obj.creditable = ["1", "true", "ya", "y", "yes"].includes(cred.toLowerCase());
    } else if (cred === "") delete obj.creditable;
    for (const k of ["description", "purchaseInvoiceId", "partnerNpwp", "transactionCode"]) {
      if (obj[k] === "") delete obj[k];
    }
    return obj;
  });
}

export async function importInputTaxInvoices(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { csv?: string; rows?: Record<string, unknown>[] } = {},
) {
  const rows = parseImportRows(body ?? {});
  const data: Array<Record<string, unknown>> = [];
  const errors: Array<{ row: number; taxInvoiceNo: string; error: string }> = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const taxInvoiceNo = String(r.taxInvoiceNo ?? r.tax_invoice_no ?? "").trim();
    try {
      if (!taxInvoiceNo) throw new LedgerError("taxInvoiceNo required", 400);
      const created = await createTaxInvoice(db, ctx, {
        direction: "IN",
        taxInvoiceNo,
        date: String(r.date ?? ""),
        partnerName: String(r.partnerName ?? r.partner_name ?? ""),
        partnerNpwp: r.partnerNpwp === undefined ? undefined : String(r.partnerNpwp),
        dpp: r.dpp as string | number | undefined,
        ppn: r.ppn as string | number | undefined,
        transactionCode: r.transactionCode === undefined ? undefined : String(r.transactionCode),
        creditable: typeof r.creditable === "boolean" ? r.creditable : undefined,
        description: r.description === undefined ? undefined : String(r.description),
        purchaseInvoiceId: r.purchaseInvoiceId ? String(r.purchaseInvoiceId) : undefined,
      });
      data.push(created);
    } catch (e) {
      errors.push({ row: i + 1, taxInvoiceNo, error: e instanceof LedgerError ? e.message : "Import row failed" });
    }
  }
  return { created: data.length, failed: errors.length, errors, data };
}

// F209: impor faktur pajak keluaran dari file PJAP/e-Faktur (CSV DJP, CSV sederhana, XML, atau JSON rows).
// NSFP dipakai apa adanya dari file, tidak membakar blok serial; NSFP yang sudah ada dilewati (idempoten).
const PJAP_COLUMNS: Record<string, string> = {
  nomorfaktur: "taxInvoiceNo", nsfp: "taxInvoiceNo", taxinvoiceno: "taxInvoiceNo", nofakturpajak: "taxInvoiceNo",
  tanggalfaktur: "date", tanggal: "date", date: "date",
  namalawan: "partnerName", nama: "partnerName", partnername: "partnerName",
  npwp: "partnerNpwp", partnernpwp: "partnerNpwp", npwplawan: "partnerNpwp",
  kdjenistransaksi: "transactionCode", transactioncode: "transactionCode", kodetransaksi: "transactionCode",
  dpp: "dpp", jumlahdpp: "dpp", ppn: "ppn", jumlahppn: "ppn", ppnbm: "ppnbm",
  keterangan: "description", description: "description",
  salesinvoiceid: "salesInvoiceId", fakturpenjualan: "salesInvoiceId",
};

function pjapNormDate(v: string): string {
  const s = String(v ?? "").trim().slice(0, 20);
  let m = /^(\d{4})[-/](\d{2})[-/](\d{2})/.exec(s);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{2})[-/](\d{2})[-/](\d{4})/.exec(s);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  return s.slice(0, 10);
}

function pjapParseXml(xml: string): Record<string, unknown>[] {
  const text = xml.replace(/<\?xml[\s\S]*?\?>/g, "").replace(/xmlns(:[\w-]+)?="[^"]*"/g, "");
  const blocks = [...text.matchAll(/<FakturPajak[\s>][\s\S]*?<\/FakturPajak>/g)].map((m) => m[0]);
  if (!blocks.length) throw new LedgerError("xml must contain FakturPajak elements", 400);
  return blocks.map((block) => {
    const obj: Record<string, unknown> = {};
    for (const m of block.matchAll(/<([A-Za-z_][\w-]*)>([^<]*)<\/\1>/g)) {
      const key = PJAP_COLUMNS[m[1].toLowerCase().replace(/[\s_-]/g, "")];
      if (key) obj[key] = m[2].trim();
    }
    if (obj.date) obj.date = pjapNormDate(String(obj.date));
    return obj;
  });
}

function parsePjapRows(body: { csv?: string; xml?: string; rows?: Record<string, unknown>[] }): Record<string, unknown>[] {
  if (Array.isArray(body.rows) && body.rows.length) return body.rows;
  if (typeof body.xml === "string" && body.xml.trim()) return pjapParseXml(body.xml);
  const text = typeof body.csv === "string" ? body.csv.replace(/^\uFEFF/, "").trim() : "";
  if (!text) throw new LedgerError("csv, xml or rows required", 400);
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
  if (lines.length < 2) throw new LedgerError("csv must contain header and at least one row", 400);
  const header = parseCsvLine(lines[0]).map((h) => PJAP_COLUMNS[h.toLowerCase().replace(/[\s_-]/g, "")] ?? "");
  if (!header.includes("taxInvoiceNo")) throw new LedgerError("csv header must include nomor_faktur or nsfp", 400);
  return lines.slice(1).map((line) => {
    const cells = parseCsvLine(line);
    const obj: Record<string, unknown> = {};
    header.forEach((key, idx) => { if (key) obj[key] = cells[idx] ?? ""; });
    if (obj.date) obj.date = pjapNormDate(String(obj.date));
    return obj;
  });
}

export async function importPjapOutTaxInvoices(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { csv?: string; xml?: string; rows?: Record<string, unknown>[] } = {},
) {
  const rows = parsePjapRows(body ?? {});
  const data: Array<Record<string, unknown>> = [];
  const skipped: Array<{ row: number; taxInvoiceNo: string; reason: string }> = [];
  const errors: Array<{ row: number; taxInvoiceNo: string; error: string }> = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const taxInvoiceNo = String(r.taxInvoiceNo ?? "").trim();
    try {
      if (!taxInvoiceNo) throw new LedgerError("taxInvoiceNo required", 400);
      const dup = await db.query(
        `SELECT 1 FROM tax_invoices WHERE company_id = $1 AND tax_invoice_no = $2 LIMIT 1`,
        [ctx.companyId, taxInvoiceNo],
      );
      if (dup.rows[0]) { skipped.push({ row: i + 1, taxInvoiceNo, reason: "already exists" }); continue; }
      const created = await createTaxInvoice(db, ctx, {
        direction: "OUT",
        taxInvoiceNo,
        date: r.date === undefined ? "" : String(r.date),
        partnerName: r.partnerName === undefined ? "" : String(r.partnerName),
        partnerNpwp: r.partnerNpwp === undefined ? undefined : String(r.partnerNpwp),
        dpp: r.dpp as string | number | undefined,
        ppn: r.ppn as string | number | undefined,
        ppnbm: r.ppnbm as string | number | undefined,
        transactionCode: r.transactionCode === undefined || String(r.transactionCode) === "" ? undefined : String(r.transactionCode),
        description: r.description === undefined ? undefined : String(r.description),
        salesInvoiceId: r.salesInvoiceId ? String(r.salesInvoiceId) : undefined,
      });
      data.push(created);
    } catch (e) {
      if (e instanceof LedgerError && e.status === 409) {
        skipped.push({ row: i + 1, taxInvoiceNo, reason: "already exists" });
      } else {
        errors.push({ row: i + 1, taxInvoiceNo, error: e instanceof LedgerError ? e.message : "Import row failed" });
      }
    }
  }
  return { created: data.length, skipped: skipped.length, failed: errors.length, skippedRows: skipped, errors, data };
}

// e-Faktur CSV: one row per tax invoice, compatible with the DJP e-Faktur desktop import.
export interface EfakturRow {
  number: string;
  date: string;
  tax_invoice_no: string;
  direction: string;
  partner_name: string;
  partner_npwp: string;
  transaction_code: string;
  dpp: string;
  ppn: string;
  ppnbm: string;
  description: string;
  sales_invoice_id: string | null;
  so_number?: string | null;
  replacement_seq?: number | null;
  // F223: faktur uang muka / faktur pelunasan yang merujuk faktur uang muka.
  is_down_payment?: boolean;
  down_payment_tax_invoice_id?: string | null;
  dp_tax_invoice_no?: string | null;
  dp_dpp?: string | null;
  dp_ppn?: string | null;
  dp_ppnbm?: string | null;
}

// F156: referensi nomor faktur pajak / nomor pesanan pada output e-Faktur mengikuti preferensi profil pajak.
function efakturRefText(
  row: { tax_invoice_no: string; so_number?: string | null },
  prefs: { includeTaxInvoiceNumber?: boolean; includePurchaseOrderNumber?: boolean },
): string {
  const parts: string[] = [];
  if (prefs.includeTaxInvoiceNumber && row.tax_invoice_no) parts.push(row.tax_invoice_no);
  if (prefs.includePurchaseOrderNumber && row.so_number) parts.push(row.so_number);
  return parts.join(" / ");
}

const EFAKTUR_LEGACY_HEADER = [
  "FK", "KD_JENIS_TRANSAKSI", "FG_PENGGANTI", "NOMOR_FAKTUR", "MASA_PAJAK", "TAHUN_PAJAK",
  "TANGGAL_FAKTUR", "NPWP", "NAMA", "ALAMAT_LENGKAP", "JUMLAH_DPP", "JUMLAH_PPN", "JUMLAH_PPNBM",
  "ID_KETERANGAN_TAMBAHAN", "FG_UANG_MUKA", "UANG_MUKA_DPP", "UANG_MUKA_PPN", "UANG_MUKA_PPNBM", "REFERENSI",
];
const EFAKTUR_CTAS_HEADER = [
  "FK", "KD_JENIS_TRANSAKSI", "FG_PENGGANTI", "NOMOR_FAKTUR", "MASA_PAJAK", "TAHUN_PAJAK",
  "TANGGAL_FAKTUR", "NPWP", "NAMA", "ALAMAT_PEMBELI", "JUMLAH_DPP", "JUMLAH_PPN", "JUMLAH_PPNBM",
  "ID_KETERANGAN_TAMBAHAN", "FG_UANG_MUKA", "UANG_MUKA_DPP", "UANG_MUKA_PPN", "UANG_MUKA_PPNBM", "REFERENSI",
];
const EFAKTUR_LT_HEADER = [
  "LT", "NPWP", "NAMA", "JALAN", "BLOK", "NOMOR", "RT", "RW", "KELURAHAN", "DISTRIK",
  "KOTA", "PROVINSI", "KODE_POS", "TELP", "EMAIL", "WEBSITE",
];
const EFAKTUR_OF_HEADER = [
  "OF", "KODE_OBJEK", "NAMA", "HARGA_SATUAN", "JUMLAH_BARANG", "HARGA_TOTAL", "DISKON",
  "DPP", "PPN", "TARIF_PPNBM", "PPNBM",
];

// Membagi nilai total ke beberapa baris secara proporsional; sisa pembulatan masuk baris terakhir.
function allocate(total: bigint, weights: bigint[]): bigint[] {
  const sum = weights.reduce((a, b) => a + b, 0n);
  if (weights.length === 0) return [];
  if (sum === 0n) {
    const out = weights.map(() => 0n);
    out[out.length - 1] = total;
    return out;
  }
  const out: bigint[] = [];
  let used = 0n;
  for (let i = 0; i < weights.length; i++) {
    if (i === weights.length - 1) {
      out.push(total - used);
    } else {
      const v = (total * weights[i]) / sum;
      out.push(v);
      used += v;
    }
  }
  return out;
}

async function efakturLinesFor(
  db: Queryable,
  companyId: string,
  inv: EfakturRow,
): Promise<{ description: string; qty: string; unit_price: string; amount: string }[]> {
  if (!inv.sales_invoice_id) return [];
  const r = await db.query<{ description: string; qty: string; unit_price: string; amount: string }>(
    `SELECT description, qty, unit_price, amount
       FROM sales_invoice_lines WHERE company_id = $1 AND invoice_id = $2
      ORDER BY description, unit_price, qty`,
    [companyId, inv.sales_invoice_id],
  );
  return r.rows;
}

export async function efakturCsv(
  db: Queryable,
  companyId: string,
  direction?: string,
  month?: string,
  format: string = "summary",
) {
  if (direction && direction !== "OUT" && direction !== "IN") throw new LedgerError("Invalid direction", 400);
  if (month && !/^\d{4}-\d{2}$/.test(month)) throw new LedgerError("month must be YYYY-MM", 400);
  if (!["summary", "legacy", "ctas"].includes(format)) {
    throw new LedgerError("format must be summary, legacy or ctas", 400);
  }
  const where = ["t.company_id = $1", "t.status = 'POSTED'"];
  const params: unknown[] = [companyId];
  if (direction) { params.push(direction); where.push(`t.direction = $${params.length}`); }
  if (month) { params.push(month); where.push(`to_char(t.date,'YYYY-MM') = $${params.length}`); }
  const prefs = await getSettings(db, companyId);
  const r = await db.query<EfakturRow>(
    `SELECT t.number, t.date, t.tax_invoice_no, t.direction, t.partner_name, t.partner_npwp, t.transaction_code,
            t.dpp, t.ppn, t.ppnbm, t.description, t.sales_invoice_id, so.number AS so_number, t.replacement_seq,
            t.is_down_payment, t.down_payment_tax_invoice_id,
            dpti.tax_invoice_no AS dp_tax_invoice_no, dpti.dpp AS dp_dpp, dpti.ppn AS dp_ppn, dpti.ppnbm AS dp_ppnbm
       FROM tax_invoices t
       LEFT JOIN sales_invoices si ON si.id = t.sales_invoice_id AND si.company_id = t.company_id
       LEFT JOIN sales_orders so ON so.id = si.so_id AND so.company_id = t.company_id
       LEFT JOIN tax_invoices dpti ON dpti.id = t.down_payment_tax_invoice_id AND dpti.company_id = t.company_id
      WHERE ${where.join(" AND ")}
      ORDER BY t.date, t.number`,
    params,
  );
  const suffix = [direction ?? "ALL", month ?? "ALL"].join("-");

  if (format === "summary") {
    const rows = r.rows.map((row) => {
      const dpp = dec(row.dpp);
      const ppn = dec(row.ppn);
      const date = dateIso(row.date);
      const [yyyy, mm, dd] = date.split("-");
      const ref = efakturRefText(row, prefs);
      const desc = row.description ?? "";
      return [
        "FK",
        row.transaction_code || "04",
        row.replacement_seq ? "1" : "0",
        row.tax_invoice_no.split("-").pop() ?? "",
        mm,
        yyyy,
        `${dd}/${mm}/${yyyy}`,
        row.partner_npwp,
        row.partner_name,
        row.direction === "OUT" ? "010" : "020",
        fmt(dpp),
        fmt(ppn),
        fmt(dpp + ppn),
        ref ? (desc ? `${desc} | ${ref}` : ref) : desc,
      ];
    });
    return {
      filename: `efaktur-${suffix}.csv`,
      header: [
        "FK", "KD_JENIS_TRANSAKSI", "FG_PENGGANTI", "NOMOR_FAKTUR", "MASA_PAJAK", "TAHUN_PAJAK",
        "TANGGAL_FAKTUR", "NPWP", "NAMA", "KODE_JENIS", "DPP", "PPN", "JUMLAH", "KETERANGAN",
      ],
      rows,
    };
  }

  // legacy = e-Faktur 3.x desktop (baris FK, LT, OF per faktur)
  // ctas   = e-Faktur 4.0 / Next (baris FK dengan ALAMAT_PEMBELI, lalu OF; tanpa LT)
  const rows: (string | number)[][] = [];
  for (const inv of r.rows) {
    const dpp = dec(inv.dpp);
    const ppn = dec(inv.ppn);
    const ppnbm = dec(inv.ppnbm ?? "0");
    const date = dateIso(inv.date);
    const [yyyy, mm, dd] = date.split("-");
    const nomor = inv.tax_invoice_no.split("-").pop() ?? "";
    const fkBase: (string | number)[] = [
      "FK",
      inv.transaction_code || "04",
      inv.replacement_seq ? "1" : "0",
      nomor,
      mm,
      yyyy,
      `${dd}/${mm}/${yyyy}`,
      inv.partner_npwp,
      inv.partner_name,
    ];
    const refBase = efakturRefText(inv, prefs);
    // F223: pelunasan mencantumkan nomor faktur uang muka sebagai referensi.
    const ref = inv.down_payment_tax_invoice_id && inv.dp_tax_invoice_no
      ? (refBase ? `${inv.dp_tax_invoice_no} / ${refBase}` : inv.dp_tax_invoice_no)
      : refBase;
    let fgUangMuka = "0";
    let umDpp = "0", umPpn = "0", umPpnbm = "0";
    if (inv.is_down_payment) {
      fgUangMuka = "1";
      umDpp = fmt(dpp);
      umPpn = fmt(ppn);
      umPpnbm = fmt(ppnbm);
    } else if (inv.down_payment_tax_invoice_id) {
      fgUangMuka = "1";
      umDpp = fmt(dec(inv.dp_dpp ?? "0"));
      umPpn = fmt(dec(inv.dp_ppn ?? "0"));
      umPpnbm = fmt(dec(inv.dp_ppnbm ?? "0"));
    }
    const fkTail = [
      fmt(dpp), fmt(ppn), fmt(ppnbm),
      "", fgUangMuka, umDpp, umPpn, umPpnbm, ref,
    ];
    if (format === "legacy") {
      rows.push([...fkBase, "", ...fkTail]);
      rows.push(["LT", inv.partner_npwp, inv.partner_name, "", "", "", "", "", "", "", "", "", "", "", "", ""]);
    } else {
      rows.push([...fkBase, "", ...fkTail]);
    }
    const lines = await efakturLinesFor(db, companyId, inv);
    if (lines.length === 0) {
      rows.push([
        "OF", "00", inv.description || inv.partner_name,
        fmt(dpp), "1.0000", fmt(dpp), "0",
        fmt(dpp), fmt(ppn), "0", fmt(ppnbm),
      ]);
      continue;
    }
    const amounts = lines.map((l) => dec(l.amount));
    const dps = allocate(dpp, amounts);
    const ppns = allocate(ppn, dps);
    lines.forEach((l, i) => {
      rows.push([
        "OF", "00", l.description || inv.partner_name,
        fmt(dec(l.unit_price)), fmt(dec(l.qty)), fmt(dec(l.amount)), "0",
        fmt(dps[i]), fmt(ppns[i]), "0", i === lines.length - 1 ? fmt(ppnbm) : "0",
      ]);
    });
  }
  return {
    filename: `efaktur-${format}-${suffix}.csv`,
    header: format === "legacy" ? EFAKTUR_LEGACY_HEADER : EFAKTUR_CTAS_HEADER,
    rows,
    ltHeader: format === "legacy" ? EFAKTUR_LT_HEADER : undefined,
    ofHeader: EFAKTUR_OF_HEADER,
  };
}

export async function emailTaxInvoice(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { to?: string },
) {
  const r = await db.query<EfakturRow & { status: string }>(
    `SELECT id, number, date, tax_invoice_no, direction, partner_name, partner_npwp, transaction_code,
            dpp, ppn, ppnbm, description, sales_invoice_id, status
       FROM tax_invoices WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const inv = r.rows[0];
  if (!inv) throw new LedgerError("Tax invoice not found", 404);
  if (inv.status === "VOID") throw new LedgerError("Tax invoice already void", 400);

  const to = String(body?.to ?? "").trim();
  if (!to) throw new LedgerError("Recipient email required", 400);
  if (!isValidEmail(to)) throw new LedgerError("Invalid recipient email", 400);

  const st = await db.query<{
    company_name: string; smtp_host: string; smtp_port: number; smtp_secure: boolean;
    smtp_user: string; smtp_pass: string; smtp_from: string;
    tax_email_subject: string | null; tax_email_body: string | null;
  }>(
    `SELECT c.name AS company_name, s.smtp_host, s.smtp_port, s.smtp_secure, s.smtp_user, s.smtp_pass, s.smtp_from,
            s.tax_email_subject, s.tax_email_body
       FROM companies c LEFT JOIN company_settings s ON s.company_id = c.id
      WHERE c.id = $1`,
    [ctx.companyId],
  );
  const cfgRow = st.rows[0];
  if (!cfgRow?.smtp_host) throw new LedgerError("SMTP not configured", 400);
  if (!cfgRow.smtp_from) throw new LedgerError("SMTP from address not configured", 400);

  const taxInvoiceNo = inv.tax_invoice_no;
  const companyName = cfgRow.company_name ?? "";
  const dppStr = fmt(dec(inv.dpp));
  const ppnStr = fmt(dec(inv.ppn));
  const ppnbmStr = fmt(dec(inv.ppnbm ?? "0"));
  const dateStr = dateIso(inv.date);
  // F208: template email khusus faktur pajak (subjek/isi kustom dengan placeholder)
  const tplVars: Record<string, string> = {
    taxinvoiceno: taxInvoiceNo,
    number: inv.number,
    companyname: companyName,
    partnername: inv.partner_name ?? "",
    partnernpwp: inv.partner_npwp || "-",
    date: dateStr,
    dpp: dppStr,
    ppn: ppnStr,
    ppnbm: ppnbmStr,
    description: inv.description || "-",
  };
  const renderTpl = (tpl: string) =>
    tpl.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (m, key: string) => {
      const v = tplVars[key.toLowerCase()];
      return v === undefined ? m : v;
    });
  const tplSubject = String(cfgRow.tax_email_subject ?? "").trim();
  const tplBody = String(cfgRow.tax_email_body ?? "");
  const hasBody = tplBody.trim().length > 0;

  const subject = tplSubject ? renderTpl(tplSubject) : `Faktur Pajak ${taxInvoiceNo}`;
  const defaultText = [
    `Faktur Pajak: ${taxInvoiceNo}`,
    `Perusahaan: ${companyName}`,
    `Tanggal: ${dateStr}`,
    `Pembeli: ${inv.partner_name} (NPWP ${inv.partner_npwp || "-"})`,
    `DPP: ${dppStr}`,
    `PPN: ${ppnStr}`,
    `PPNBM: ${ppnbmStr}`,
    `Keterangan: ${inv.description || "-"}`,
  ].join("\n");
  const text = hasBody ? renderTpl(tplBody) : defaultText;
  const defaultHtml = `<h3>Faktur Pajak ${escapeHtml(taxInvoiceNo)}</h3>
<p><b>Perusahaan:</b> ${escapeHtml(companyName)}<br/>
<b>Tanggal:</b> ${escapeHtml(dateStr)}<br/>
<b>Pembeli:</b> ${escapeHtml(inv.partner_name)}<br/>
<b>NPWP Pembeli:</b> ${escapeHtml(inv.partner_npwp || "-")}</p>
<table border="1" cellpadding="4" cellspacing="0">
<tr><th align="left">DPP</th><td>${dppStr}</td></tr>
<tr><th align="left">PPN</th><td>${ppnStr}</td></tr>
<tr><th align="left">PPNBM</th><td>${ppnbmStr}</td></tr>
</table>
<p><b>Keterangan:</b> ${escapeHtml(inv.description || "-")}</p>`;
  const html = hasBody
    ? `<div>${escapeHtml(text).replace(/\r?\n/g, "<br/>")}</div>`
    : defaultHtml;

  try {
    await sendMail(
      {
        host: cfgRow.smtp_host,
        port: Number(cfgRow.smtp_port ?? 587),
        secure: Boolean(cfgRow.smtp_secure),
        user: cfgRow.smtp_user ?? "",
        pass: cfgRow.smtp_pass ?? "",
        from: cfgRow.smtp_from,
      },
      { to, subject, text, html },
    );
  } catch (e) {
    if (e instanceof MailerError) throw new LedgerError(`Failed to send email: ${e.message}`, 400);
    throw e;
  }

  const upd = await db.query<{ emailed_at: string | Date }>(
    `UPDATE tax_invoices SET emailed_at = now(), emailed_to = $1
      WHERE id = $2 AND company_id = $3 RETURNING emailed_at`,
    [to, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "EMAIL",
    entity: "tax_invoice",
    entityId: id,
    detail: { to, taxInvoiceNo, number: inv.number },
  });
  return {
    id,
    number: inv.number,
    taxInvoiceNo,
    to,
    subject,
    emailedAt: upd.rows[0]?.emailed_at ?? null,
  };
}

// F188: email faktur pajak keluaran massal — antrean faktur POSTED belum terkirim
// dicocokkan ke email pelanggan lewat faktur penjualan/PO, NPWP, lalu nama lawan.
const EMAIL_QUEUE_SELECT = `
  SELECT ti.id, ti.number, ti.tax_invoice_no, ti.date, ti.partner_name, ti.partner_npwp,
         ti.dpp, ti.ppn, ti.ppnbm,
         COALESCE(
           (SELECT NULLIF(c.email, '') FROM sales_invoices si
              JOIN sales_orders so ON so.id = si.so_id AND so.company_id = si.company_id
              JOIN contacts c ON c.id = so.customer_id AND c.company_id = si.company_id
             WHERE si.id = ti.sales_invoice_id AND si.company_id = ti.company_id LIMIT 1),
           (SELECT NULLIF(c.email, '') FROM contacts c
             WHERE c.company_id = ti.company_id AND ti.partner_npwp <> '' AND c.npwp = ti.partner_npwp LIMIT 1),
           (SELECT NULLIF(c.email, '') FROM contacts c
             WHERE c.company_id = ti.company_id AND lower(c.name) = lower(ti.partner_name) LIMIT 1),
           ''
         ) AS email
    FROM tax_invoices ti
   WHERE ti.company_id = $1 AND ti.status = 'POSTED' AND ti.direction = 'OUT' AND ti.emailed_at IS NULL`;

interface EmailQueueRow {
  id: string; number: string; tax_invoice_no: string; date: string | Date;
  partner_name: string; partner_npwp: string; dpp: string; ppn: string; ppnbm: string; email: string;
}

export async function taxInvoiceEmailQueue(db: Queryable, companyId: string, month?: string) {
  const m = month ? validMonth(month) : null;
  const r = await db.query<EmailQueueRow>(
    `${EMAIL_QUEUE_SELECT} AND ($2::text IS NULL OR to_char(ti.date, 'YYYY-MM') = $2)
      ORDER BY ti.date, ti.number`,
    [companyId, m],
  );
  const data = r.rows.map((x) => ({
    id: x.id, number: x.number, taxInvoiceNo: x.tax_invoice_no, date: dateIso(x.date),
    partnerName: x.partner_name, partnerNpwp: x.partner_npwp ?? "",
    dpp: x.dpp, ppn: x.ppn, ppnbm: x.ppnbm ?? "0", email: x.email ?? "",
    ready: isValidEmail(String(x.email ?? "").trim()),
  }));
  return {
    month: m,
    data,
    total: data.length,
    ready: data.filter((x) => x.ready).length,
    missingEmail: data.filter((x) => !x.ready).length,
  };
}

export async function emailTaxInvoiceBatch(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { month?: string; ids?: string[] } = {},
) {
  const month = body?.month ? validMonth(body.month) : null;
  const rawIds = Array.isArray(body?.ids) ? body.ids : [];
  const ids = rawIds.map((v) => String(v ?? "").trim()).filter(Boolean);
  if (!month && !ids.length) throw new LedgerError("month or ids required", 400);
  if (ids.some((id) => !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))) {
    throw new LedgerError("Invalid tax invoice id", 400);
  }
  const smtp = await db.query<{ smtp_host: string }>(
    `SELECT smtp_host FROM company_settings WHERE company_id = $1`,
    [ctx.companyId],
  );
  if (!smtp.rows[0]?.smtp_host) throw new LedgerError("SMTP not configured", 400);

  let rows: EmailQueueRow[];
  if (ids.length) {
    const r = await db.query<EmailQueueRow>(
      `${EMAIL_QUEUE_SELECT} AND ti.id = ANY($2::uuid[]) ORDER BY ti.date, ti.number`,
      [ctx.companyId, ids],
    );
    rows = r.rows;
  } else {
    const r = await db.query<EmailQueueRow>(
      `${EMAIL_QUEUE_SELECT} AND to_char(ti.date, 'YYYY-MM') = $2 ORDER BY ti.date, ti.number`,
      [ctx.companyId, month],
    );
    rows = r.rows;
  }

  const sent: { id: string; taxInvoiceNo: string; to: string; emailedAt: unknown }[] = [];
  const skipped: { id: string; taxInvoiceNo: string; partnerName: string; reason: string }[] = [];
  for (const row of rows) {
    const to = String(row.email ?? "").trim();
    if (!to) {
      skipped.push({ id: row.id, taxInvoiceNo: row.tax_invoice_no, partnerName: row.partner_name, reason: "Recipient email required" });
      continue;
    }
    if (!isValidEmail(to)) {
      skipped.push({ id: row.id, taxInvoiceNo: row.tax_invoice_no, partnerName: row.partner_name, reason: "Invalid recipient email" });
      continue;
    }
    try {
      const out = await emailTaxInvoice(db, ctx, row.id, { to });
      sent.push({ id: row.id, taxInvoiceNo: row.tax_invoice_no, to, emailedAt: out.emailedAt });
    } catch (e) {
      if (!(e instanceof LedgerError)) throw e;
      skipped.push({ id: row.id, taxInvoiceNo: row.tax_invoice_no, partnerName: row.partner_name, reason: e.message });
    }
  }
  return {
    month,
    total: rows.length,
    sentCount: sent.length,
    skippedCount: skipped.length,
    sent,
    skipped,
  };
}

function escapeHtml(v: string): string {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
}

export async function voidTaxInvoice(db: Queryable, ctx: { companyId: string; userId: string }, id: string) {
  const r = await db.query<{ id: string; number: string; status: string }>(
    `SELECT id, number, status FROM tax_invoices WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const row = r.rows[0];
  if (!row) throw new LedgerError("Tax invoice not found", 404);
  if (row.status === "VOID") throw new LedgerError("Tax invoice already void", 400);
  if (row.status === "REPLACED") throw new LedgerError("Tax invoice already replaced", 400);
  const settled = await db.query(
    `SELECT 1 FROM tax_invoices WHERE company_id = $1 AND down_payment_tax_invoice_id = $2 AND status = 'POSTED' LIMIT 1`,
    [ctx.companyId, id],
  );
  if (settled.rows[0]) throw new LedgerError("Tax invoice referenced by settlement tax invoice", 400);
  await db.query(`UPDATE tax_invoices SET status = 'VOID' WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "VOID", entity: "tax_invoice", entityId: id, detail: { number: row.number } });
  return { id, number: row.number, status: "VOID" };
}

function validMonth(month: string | undefined): string {
  if (!month || !/^\d{4}-\d{2}$/.test(month)) throw new LedgerError("month required (YYYY-MM)", 400);
  return month;
}

export type VatReportType = "ALL" | "OUTPUT" | "INPUT";
export type VatCreditableFilter = "ALL" | "CREDITED" | "NOT_CREDITED";

export interface VatReturnOpts {
  type?: string;
  creditable?: string;
  branchId?: string;
}

// F136: tipe pelaporan (Masukan/Keluaran/Keduanya) + filter status dikreditkan PPN Masukan.
// Totals/payable selalu dihitung dari kedua sisi agar angka SPT tetap utuh; filter hanya
// memangkas daftar rincian yang ditampilkan/diekspor.
function normalizeVatOpts(opts: VatReturnOpts = {}): { type: VatReportType; creditable: VatCreditableFilter } {
  const type = (opts.type ?? "ALL").toUpperCase();
  if (type !== "ALL" && type !== "OUTPUT" && type !== "INPUT") {
    throw new LedgerError("type must be ALL, OUTPUT, or INPUT", 400);
  }
  const creditable = (opts.creditable ?? "ALL").toUpperCase();
  if (creditable !== "ALL" && creditable !== "CREDITED" && creditable !== "NOT_CREDITED") {
    throw new LedgerError("creditable must be ALL, CREDITED, or NOT_CREDITED", 400);
  }
  return { type, creditable };
}

// SPT Masa PPN (1111): output - input - prior credit, plus PPNBM detail.
export async function vatReturn(
  db: Queryable,
  companyId: string,
  month?: string,
  priorCredit?: string | number,
  opts: VatReturnOpts = {},
) {
  const m = validMonth(month);
  const { type, creditable } = normalizeVatOpts(opts);
  const prior = priorCredit === undefined || priorCredit === null || priorCredit === ""
    ? 0n
    : dec(priorCredit);
  if (prior < 0n) throw new LedgerError("priorCredit must be non-negative", 400);
  const branchId = parseBranchFilter(opts.branchId);
  const params: unknown[] = [companyId, m];
  let branchCond = "";
  if (branchId) { params.push(branchId); branchCond = ` AND branch_id = $${params.length}`; }
  const r = await db.query<{
    number: string; date: string; tax_invoice_no: string; partner_name: string;
    direction: string; dpp: string; ppn: string; ppnbm: string; creditable: boolean;
  }>(
    `SELECT number, date, tax_invoice_no, partner_name, direction, dpp, ppn, ppnbm, creditable
       FROM tax_invoices
      WHERE company_id = $1 AND status = 'POSTED' AND to_char(date,'YYYY-MM') = $2${branchCond}
      ORDER BY date, number`,
    params,
  );
  const detail_out: unknown[] = [];
  const detail_in: unknown[] = [];
  let output = 0n;
  let input = 0n;
  let ppnbmTotal = 0n;
  for (const row of r.rows) {
    const ppnbm = dec(row.ppnbm);
    ppnbmTotal += ppnbm;
    const isCreditable = Boolean(row.creditable);
    const item = {
      number: row.number,
      date: dateIso(row.date),
      tax_invoice_no: row.tax_invoice_no,
      partner_name: row.partner_name,
      dpp: fmt(dec(row.dpp)),
      ppn: fmt(dec(row.ppn)),
      ppnbm: fmt(ppnbm),
      creditable: isCreditable,
      creditable_status: isCreditable ? "DIKREDITKAN" : "TIDAK_DIKREDITKAN",
    };
    if (row.direction === "OUT") {
      output += dec(row.ppn);
      if (type !== "INPUT") detail_out.push(item);
    } else {
      input += dec(row.ppn);
      if (type === "OUTPUT") continue;
      if (creditable === "CREDITED" && !isCreditable) continue;
      if (creditable === "NOT_CREDITED" && isCreditable) continue;
      detail_in.push(item);
    }
  }
  const payable = output - input - prior;
  const status = payable > 0n ? "KURANG_BAYAR" : payable < 0n ? "LEBIH_BAYAR" : "NOL";
  return {
    month: m,
    report_type: type,
    creditable_filter: creditable,
    branch_id: branchId ?? null,
    output: fmt(output),
    input: fmt(input),
    ppnbm: fmt(ppnbmTotal),
    prior_credit: fmt(prior),
    payable: fmt(payable),
    status,
    overpayment: fmt(payable < 0n ? -payable : 0n),
    detail_out,
    detail_in,
  };
}

export async function vatReturnCsv(
  db: Queryable,
  companyId: string,
  month?: string,
  priorCredit?: string | number,
  opts: VatReturnOpts = {},
) {
  const rep = await vatReturn(db, companyId, month, priorCredit, opts);
  type Detail = { date: string; tax_invoice_no: string; partner_name: string; dpp: string; ppn: string; ppnbm: string };
  const toRow = (d: unknown, arah: string) => {
    const it = d as Detail;
    return [rep.month, it.date, it.tax_invoice_no, it.partner_name, arah, it.dpp, it.ppn, it.ppnbm];
  };
  return {
    filename: `spt-ppn-${rep.month}.csv`,
    header: ["Masa Pajak", "Tanggal", "No Faktur Pajak", "Lawan", "Arah", "DPP", "PPN", "PPNBM"],
    rows: [
      ...rep.detail_out.map((d) => toRow(d, "OUT")),
      ...rep.detail_in.map((d) => toRow(d, "IN")),
    ],
  };
}

function xmlEscape(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// e-Faktur XML export (generic DJP-style envelope; plain XML, not a signed DJP file).
export async function efakturXml(db: Queryable, companyId: string, direction?: string, month?: string) {
  if (direction && direction !== "OUT" && direction !== "IN") throw new LedgerError("Invalid direction", 400);
  if (month && !/^\d{4}-\d{2}$/.test(month)) throw new LedgerError("month must be YYYY-MM", 400);
  const where = ["t.company_id = $1", "t.status = 'POSTED'"];
  const params: unknown[] = [companyId];
  if (direction) { params.push(direction); where.push(`t.direction = $${params.length}`); }
  if (month) { params.push(month); where.push(`to_char(t.date,'YYYY-MM') = $${params.length}`); }
  const r = await db.query<{
    number: string; date: string; tax_invoice_no: string; direction: string; partner_name: string;
    partner_npwp: string; transaction_code: string; dpp: string; ppn: string; ppnbm: string; description: string;
    so_number: string | null; replacement_seq: number | null;
    is_down_payment: boolean; down_payment_tax_invoice_id: string | null;
    dp_tax_invoice_no: string | null; dp_dpp: string | null; dp_ppn: string | null; dp_ppnbm: string | null;
  }>(
    `SELECT t.number, t.date, t.tax_invoice_no, t.direction, t.partner_name, t.partner_npwp, t.transaction_code,
            t.dpp, t.ppn, t.ppnbm, t.description, so.number AS so_number, t.replacement_seq,
            t.is_down_payment, t.down_payment_tax_invoice_id,
            dpti.tax_invoice_no AS dp_tax_invoice_no, dpti.dpp AS dp_dpp, dpti.ppn AS dp_ppn, dpti.ppnbm AS dp_ppnbm
       FROM tax_invoices t
       LEFT JOIN sales_invoices si ON si.id = t.sales_invoice_id AND si.company_id = t.company_id
       LEFT JOIN sales_orders so ON so.id = si.so_id AND so.company_id = t.company_id
       LEFT JOIN tax_invoices dpti ON dpti.id = t.down_payment_tax_invoice_id AND dpti.company_id = t.company_id
      WHERE ${where.join(" AND ")}
      ORDER BY t.date, t.number`,
    params,
  );
  const prefs = await getSettings(db, companyId);
  const lines: string[] = ['<?xml version="1.0" encoding="UTF-8"?>', "<eFaktur>"];
  for (const row of r.rows) {
    lines.push("  <Faktur>");
    lines.push(`    <Nomor>${xmlEscape(row.number)}</Nomor>`);
    lines.push(`    <NoFakturPajak>${xmlEscape(row.tax_invoice_no)}</NoFakturPajak>`);
    lines.push(`    <Tanggal>${xmlEscape(dateIso(row.date))}</Tanggal>`);
    lines.push(`    <Arah>${xmlEscape(row.direction)}</Arah>`);
    lines.push(`    <KodeTransaksi>${xmlEscape(row.transaction_code)}</KodeTransaksi>`);
    lines.push(`    <NPWP>${xmlEscape(row.partner_npwp)}</NPWP>`);
    lines.push(`    <Nama>${xmlEscape(row.partner_name)}</Nama>`);
    lines.push(`    <DPP>${xmlEscape(fmt(dec(row.dpp)))}</DPP>`);
    lines.push(`    <PPN>${xmlEscape(fmt(dec(row.ppn)))}</PPN>`);
    lines.push(`    <PPNBM>${xmlEscape(fmt(dec(row.ppnbm)))}</PPNBM>`);
    lines.push(`    <Keterangan>${xmlEscape(row.description)}</Keterangan>`);
    if (row.replacement_seq) lines.push(`    <Pengganti>${xmlEscape(String(row.replacement_seq))}</Pengganti>`);
    const refBase = efakturRefText(row, prefs);
    const ref = row.down_payment_tax_invoice_id && row.dp_tax_invoice_no
      ? (refBase ? `${row.dp_tax_invoice_no} / ${refBase}` : row.dp_tax_invoice_no)
      : refBase;
    if (ref) lines.push(`    <Referensi>${xmlEscape(ref)}</Referensi>`);
    if (row.is_down_payment) {
      lines.push("    <FG_UangMuka>1</FG_UangMuka>");
      lines.push(`    <UangMukaDPP>${xmlEscape(fmt(dec(row.dpp)))}</UangMukaDPP>`);
      lines.push(`    <UangMukaPPN>${xmlEscape(fmt(dec(row.ppn)))}</UangMukaPPN>`);
      lines.push(`    <UangMukaPPNBM>${xmlEscape(fmt(dec(row.ppnbm)))}</UangMukaPPNBM>`);
    } else if (row.down_payment_tax_invoice_id) {
      lines.push("    <FG_UangMuka>1</FG_UangMuka>");
      lines.push(`    <UangMukaDPP>${xmlEscape(fmt(dec(row.dp_dpp ?? "0")))}</UangMukaDPP>`);
      lines.push(`    <UangMukaPPN>${xmlEscape(fmt(dec(row.dp_ppn ?? "0")))}</UangMukaPPN>`);
      lines.push(`    <UangMukaPPNBM>${xmlEscape(fmt(dec(row.dp_ppnbm ?? "0")))}</UangMukaPPNBM>`);
    }
    lines.push("  </Faktur>");
  }
  lines.push("</eFaktur>");
  return {
    filename: `efaktur-${month || direction || "all"}.xml`,
    xml: lines.join("\n") + "\n",
  };
}

export type { TaxKind };
