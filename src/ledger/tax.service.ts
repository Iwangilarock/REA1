import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber, postJournal } from "../ledger.js";

const KINDS = ["PPN_OUT", "PPN_IN", "PPH21", "PPH23", "PPH_FINAL", "PPH_15", "PPH_22", "PPH_24", "PPH_4_2"] as const;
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
};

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
  for (const t of DEFAULT_TAX) {
    const acc = await accountByCode(db, companyId, t.account);
    await db.query(
      `INSERT INTO taxes (id, company_id, code, name, kind, rate, account_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (company_id, code) DO NOTHING`,
      [randomUUID(), companyId, t.code, t.name, t.kind, t.rate, acc.id],
    );
  }
}

async function rowToJson(db: Queryable, companyId: string, row: {
  id: string; code: string; name: string; kind: string; rate: string; account_id: string; is_active: boolean;
}) {
  const acc = await db.query<{ code: string }>(`SELECT code FROM accounts WHERE id = $1`, [row.account_id]);
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    kind: row.kind,
    rate: fmt(dec(row.rate)),
    account_id: row.account_id,
    account_code: acc.rows[0]?.code ?? "",
    is_active: Boolean(row.is_active),
  };
}

export async function listTaxes(db: Queryable, companyId: string) {
  await ensureSeeded(db, companyId);
  const r = await db.query<{
    id: string; code: string; name: string; kind: string; rate: string; account_id: string; is_active: boolean;
  }>(
    `SELECT id, code, name, kind, rate, account_id, is_active FROM taxes WHERE company_id = $1 ORDER BY code`,
    [companyId],
  );
  const data = [];
  for (const row of r.rows) data.push(await rowToJson(db, companyId, row));
  return { data };
}

export async function createTax(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { code?: string; name?: string; kind?: string; rate?: string | number; accountId?: string },
) {
  await ensureSeeded(db, ctx.companyId);
  if (!body?.code || !body?.name || !body?.kind) throw new LedgerError("code, name and kind required", 400);
  if (!KINDS.includes(body.kind as TaxKind)) throw new LedgerError("Invalid tax kind", 400);
  const rate = validRate(body.rate ?? "0");
  const exists = await db.query(`SELECT 1 FROM taxes WHERE company_id = $1 AND code = $2`, [ctx.companyId, body.code]);
  if (exists.rows.length) throw new LedgerError("Tax code already exists", 400);
  let accountId = body.accountId;
  if (!accountId) accountId = (await accountByCode(db, ctx.companyId, DEFAULT_ACCOUNT[body.kind as TaxKind])).id;
  else {
    const chk = await db.query(`SELECT 1 FROM accounts WHERE id = $1 AND company_id = $2`, [accountId, ctx.companyId]);
    if (!chk.rows.length) throw new LedgerError("Account not found", 400);
  }
  const id = randomUUID();
  await db.query(
    `INSERT INTO taxes (id, company_id, code, name, kind, rate, account_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [id, ctx.companyId, body.code, body.name, body.kind, fmt(rate), accountId],
  );
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "CREATE", entity: "tax", entityId: id, detail: { code: body.code } });
  return (await listTaxes(db, ctx.companyId)).data.find((t) => t.id === id);
}

export async function updateTax(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { name?: string; rate?: string | number; isActive?: boolean },
) {
  const cur = await db.query<{ name: string; rate: string; is_active: boolean }>(
    `SELECT name, rate, is_active FROM taxes WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const row = cur.rows[0];
  if (!row) throw new LedgerError("Tax not found", 404);
  const name = body.name ?? row.name;
  const rate = body.rate !== undefined ? validRate(body.rate) : dec(row.rate);
  const isActive = body.isActive === undefined ? row.is_active : body.isActive;
  await db.query(`UPDATE taxes SET name = $1, rate = $2, is_active = $3 WHERE id = $4 AND company_id = $5`, [
    name,
    fmt(rate),
    isActive,
    id,
    ctx.companyId,
  ]);
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "UPDATE", entity: "tax", entityId: id, detail: { name } });
  const r = await db.query<{
    id: string; code: string; name: string; kind: string; rate: string; account_id: string; is_active: boolean;
  }>(`SELECT id, code, name, kind, rate, account_id, is_active FROM taxes WHERE id = $1`, [id]);
  return rowToJson(db, ctx.companyId, r.rows[0]);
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

export async function listSerials(db: Queryable, companyId: string) {
  const r = await db.query(
    `SELECT id, prefix, year, start_no, end_no, next_no, created_at
       FROM tax_invoice_serials WHERE company_id = $1 ORDER BY year DESC, prefix`,
    [companyId],
  );
  return { data: r.rows };
}

export async function createSerial(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { prefix?: string; year?: number; startNo?: number; endNo?: number },
) {
  if (!body?.prefix) throw new LedgerError("prefix required", 400);
  const year = Number(body.year);
  const startNo = Number(body.startNo);
  const endNo = Number(body.endNo);
  if (!Number.isInteger(year) || !Number.isInteger(startNo) || !Number.isInteger(endNo)) {
    throw new LedgerError("year, startNo and endNo must be integers", 400);
  }
  if (startNo > endNo) throw new LedgerError("startNo must be <= endNo", 400);
  const overlap = await db.query(
    `SELECT 1 FROM tax_invoice_serials
      WHERE company_id = $1 AND prefix = $2 AND year = $3
        AND NOT (end_no < $4 OR start_no > $5) LIMIT 1`,
    [ctx.companyId, body.prefix, year, startNo, endNo],
  );
  if (overlap.rows.length) throw new LedgerError("Serial range overlaps", 400);
  const id = randomUUID();
  await db.query(
    `INSERT INTO tax_invoice_serials (id, company_id, prefix, year, start_no, end_no, next_no)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [id, ctx.companyId, body.prefix, year, startNo, endNo, startNo],
  );
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "CREATE", entity: "tax_invoice_serial", entityId: id, detail: { prefix: body.prefix, year } });
  return { id, prefix: body.prefix, year, start_no: startNo, end_no: endNo, next_no: startNo };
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
    transactionCode?: string;
  },
) {
  if (!body?.date || !body?.direction || !body?.partnerName) {
    throw new LedgerError("date, direction and partnerName required", 400);
  }
  if (body.direction !== "OUT" && body.direction !== "IN") throw new LedgerError("Invalid direction", 400);
  const transactionCode = body.transactionCode || "04";
  if (!/^\d{2}$/.test(transactionCode)) throw new LedgerError("transactionCode must be 2 digits", 400);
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

  if (body.salesInvoiceId) {
    const inv = await db.query<{ id: string; total: string; tax_amount: string }>(
      `SELECT id, total, tax_amount FROM sales_invoices WHERE id = $1 AND company_id = $2`,
      [body.salesInvoiceId, ctx.companyId],
    );
    const row = inv.rows[0];
    if (!row) throw new LedgerError("Sales invoice not found", 404);
    salesInvoiceId = row.id;
    if (body.dpp === undefined || body.dpp === null || body.dpp === "") dpp = dec(row.total);
    if (body.ppn === undefined || body.ppn === null || body.ppn === "") ppn = dec(row.tax_amount);
  }

  if (dpp < 0n || ppn < 0n || ppnbm < 0n) throw new LedgerError("DPP, PPN and PPNBM must be non-negative", 400);
  if (dpp === 0n && ppn === 0n) throw new LedgerError("DPP and PPN cannot both be zero", 400);

  const serial = await db.query<{ id: string; next_no: number; end_no: number }>(
    `SELECT id, next_no, end_no FROM tax_invoice_serials
      WHERE company_id = $1 AND prefix = $2 AND year = $3 AND next_no <= end_no
      ORDER BY next_no, created_at LIMIT 1`,
    [ctx.companyId, prefix, year],
  );
  const ser = serial.rows[0];
  if (!ser) throw new LedgerError("No tax invoice serial available", 400);

  const taxInvoiceNo = `${prefix}-${year}-${String(ser.next_no).padStart(8, "0")}`;
  await db.query(`UPDATE tax_invoice_serials SET next_no = next_no + 1 WHERE id = $1`, [ser.id]);

  const number = await nextNumber(db, ctx.companyId, "FP", "tax_invoices");
  const id = randomUUID();
  await db.query(
    `INSERT INTO tax_invoices
       (id, company_id, number, date, tax_invoice_no, direction, partner_name, dpp, ppn, ppnbm, description, sales_invoice_id, partner_npwp, transaction_code)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [id, ctx.companyId, number, date, taxInvoiceNo, body.direction, body.partnerName, fmt(dpp), fmt(ppn), fmt(ppnbm), body.description ?? "", salesInvoiceId, partnerNpwp, transactionCode],
  );
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "POST", entity: "tax_invoice", entityId: id, detail: { number, taxInvoiceNo } });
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
    partner_npwp: partnerNpwp,
    transaction_code: transactionCode,
    status: "POSTED",
  };
}

export async function listTaxInvoices(db: Queryable, companyId: string, direction?: string, month?: string) {
  const where = ["company_id = $1"];
  const params: unknown[] = [companyId];
  if (direction) { params.push(direction); where.push(`direction = $${params.length}`); }
  if (month) { params.push(month); where.push(`to_char(date,'YYYY-MM') = $${params.length}`); }
  const r = await db.query<{
    id: string; number: string; date: string; tax_invoice_no: string; direction: string; partner_name: string;
    dpp: string; ppn: string; ppnbm: string; description: string; sales_invoice_id: string | null;
    partner_npwp: string; transaction_code: string; status: string; created_at: string;
  }>(
    `SELECT id, number, date, tax_invoice_no, direction, partner_name, dpp, ppn, ppnbm, description,
            sales_invoice_id, partner_npwp, transaction_code, status, created_at
       FROM tax_invoices WHERE ${where.join(" AND ")}
      ORDER BY date DESC, number DESC`,
    params,
  );
  return {
    data: r.rows.map((row) => ({
      ...row,
      date: dateIso(row.date),
      dpp: fmt(dec(row.dpp)),
      ppn: fmt(dec(row.ppn)),
      ppnbm: fmt(dec(row.ppnbm)),
    })),
  };
}

// e-Faktur CSV: one row per tax invoice, compatible with the DJP e-Faktur desktop import.
export async function efakturCsv(db: Queryable, companyId: string, direction?: string, month?: string) {
  if (direction && direction !== "OUT" && direction !== "IN") throw new LedgerError("Invalid direction", 400);
  if (month && !/^\d{4}-\d{2}$/.test(month)) throw new LedgerError("month must be YYYY-MM", 400);
  const where = ["company_id = $1", "status = 'POSTED'"];
  const params: unknown[] = [companyId];
  if (direction) { params.push(direction); where.push(`direction = $${params.length}`); }
  if (month) { params.push(month); where.push(`to_char(date,'YYYY-MM') = $${params.length}`); }
  const r = await db.query<{
    number: string; date: string; tax_invoice_no: string; direction: string; partner_name: string;
    partner_npwp: string; transaction_code: string; dpp: string; ppn: string; description: string;
  }>(
    `SELECT number, date, tax_invoice_no, direction, partner_name, partner_npwp, transaction_code, dpp, ppn, description
       FROM tax_invoices WHERE ${where.join(" AND ")}
      ORDER BY date, number`,
    params,
  );
  const rows = r.rows.map((row) => {
    const dpp = dec(row.dpp);
    const ppn = dec(row.ppn);
    const date = dateIso(row.date);
    const [yyyy, mm, dd] = date.split("-");
    return [
      "FK",
      row.transaction_code || "04",
      "0",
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
      row.description ?? "",
    ];
  });
  const suffix = [direction ?? "ALL", month ?? "ALL"].join("-");
  return {
    filename: `efaktur-${suffix}.csv`,
    header: [
      "FK", "KD_JENIS_TRANSAKSI", "FG_PENGGANTI", "NOMOR_FAKTUR", "MASA_PAJAK", "TAHUN_PAJAK",
      "TANGGAL_FAKTUR", "NPWP", "NAMA", "KODE_JENIS", "DPP", "PPN", "JUMLAH", "KETERANGAN",
    ],
    rows,
  };
}

export async function voidTaxInvoice(db: Queryable, ctx: { companyId: string; userId: string }, id: string) {
  const r = await db.query<{ id: string; number: string; status: string }>(
    `SELECT id, number, status FROM tax_invoices WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const row = r.rows[0];
  if (!row) throw new LedgerError("Tax invoice not found", 404);
  if (row.status === "VOID") throw new LedgerError("Tax invoice already void", 400);
  await db.query(`UPDATE tax_invoices SET status = 'VOID' WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, { companyId: ctx.companyId, userId: ctx.userId, action: "VOID", entity: "tax_invoice", entityId: id, detail: { number: row.number } });
  return { id, number: row.number, status: "VOID" };
}

function validMonth(month: string | undefined): string {
  if (!month || !/^\d{4}-\d{2}$/.test(month)) throw new LedgerError("month required (YYYY-MM)", 400);
  return month;
}

// SPT Masa PPN (1111): output - input - prior credit, plus PPNBM detail.
export async function vatReturn(db: Queryable, companyId: string, month?: string, priorCredit?: string | number) {
  const m = validMonth(month);
  const prior = priorCredit === undefined || priorCredit === null || priorCredit === ""
    ? 0n
    : dec(priorCredit);
  if (prior < 0n) throw new LedgerError("priorCredit must be non-negative", 400);
  const r = await db.query<{
    number: string; date: string; tax_invoice_no: string; partner_name: string;
    direction: string; dpp: string; ppn: string; ppnbm: string;
  }>(
    `SELECT number, date, tax_invoice_no, partner_name, direction, dpp, ppn, ppnbm
       FROM tax_invoices
      WHERE company_id = $1 AND status = 'POSTED' AND to_char(date,'YYYY-MM') = $2
      ORDER BY date, number`,
    [companyId, m],
  );
  const detail_out: unknown[] = [];
  const detail_in: unknown[] = [];
  let output = 0n;
  let input = 0n;
  let ppnbmTotal = 0n;
  for (const row of r.rows) {
    const ppnbm = dec(row.ppnbm);
    ppnbmTotal += ppnbm;
    const item = {
      number: row.number,
      date: dateIso(row.date),
      tax_invoice_no: row.tax_invoice_no,
      partner_name: row.partner_name,
      dpp: fmt(dec(row.dpp)),
      ppn: fmt(dec(row.ppn)),
      ppnbm: fmt(ppnbm),
    };
    if (row.direction === "OUT") { output += dec(row.ppn); detail_out.push(item); }
    else { input += dec(row.ppn); detail_in.push(item); }
  }
  const payable = output - input - prior;
  const status = payable > 0n ? "KURANG_BAYAR" : payable < 0n ? "LEBIH_BAYAR" : "NOL";
  return {
    month: m,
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

export async function vatReturnCsv(db: Queryable, companyId: string, month?: string, priorCredit?: string | number) {
  const rep = await vatReturn(db, companyId, month, priorCredit);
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
  const where = ["company_id = $1", "status = 'POSTED'"];
  const params: unknown[] = [companyId];
  if (direction) { params.push(direction); where.push(`direction = $${params.length}`); }
  if (month) { params.push(month); where.push(`to_char(date,'YYYY-MM') = $${params.length}`); }
  const r = await db.query<{
    number: string; date: string; tax_invoice_no: string; direction: string; partner_name: string;
    partner_npwp: string; transaction_code: string; dpp: string; ppn: string; ppnbm: string; description: string;
  }>(
    `SELECT number, date, tax_invoice_no, direction, partner_name, partner_npwp, transaction_code,
            dpp, ppn, ppnbm, description
       FROM tax_invoices WHERE ${where.join(" AND ")}
      ORDER BY date, number`,
    params,
  );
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
    lines.push("  </Faktur>");
  }
  lines.push("</eFaktur>");
  return {
    filename: `efaktur-${month || direction || "all"}.xml`,
    xml: lines.join("\n") + "\n",
  };
}

export type { TaxKind };
