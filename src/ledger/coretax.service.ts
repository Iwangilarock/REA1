import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError } from "../ledger.js";

export const CORETAX_KINDS = ["BP21", "BP26", "BPPU", "BPNR"] as const;
export type CoretaxKind = (typeof CORETAX_KINDS)[number];
const ROOT: Record<CoretaxKind, string> = {
  BP21: "Bp21Bulk",
  BP26: "BP26Bulk",
  BPPU: "BpuBulk",
  BPNR: "BPNRBulk",
};
const LIST: Record<CoretaxKind, string> = {
  BP21: "ListOfBp21",
  BP26: "ListOfBP26",
  BPPU: "ListOfBpu",
  BPNR: "ListOfBPNR",
};
const ITEM: Record<CoretaxKind, string> = { BP21: "Bp21", BP26: "BP26", BPPU: "Bpu", BPNR: "BPNR" };

function esc(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function el(tag: string, v: unknown, indent: string): string {
  if (v === null || v === undefined || v === "") return `${indent}<${tag} xsi:nil="true"/>`;
  return `${indent}<${tag}>${esc(v)}</${tag}>`;
}

function period(month: string): { m: number; y: number } {
  const [y, m] = month.split("-").map(Number);
  return { m, y };
}

function dateOnly(v: string | Date | null): string | null {
  if (!v) return null;
  return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
}

async function companyTin(db: Queryable, companyId: string): Promise<string> {
  const r = await db.query<{ npwp: string }>(`SELECT npwp FROM company_settings WHERE company_id = $1`, [companyId]);
  const tin = (r.rows[0]?.npwp ?? "").replace(/\D/g, "");
  return tin || "0000000000000000";
}

interface Pph21Row {
  number: string;
  date: string | Date;
  tax_kind: string;
  counterpart_name: string;
  counterpart_tin: string;
  counterpart_country: string;
  counterpart_address: string;
  counterpart_dob: string | Date | null;
  counterpart_birth_city: string;
  counterpart_passport: string;
  counterpart_kitas: string;
  counterpart_receipt_number: string;
  status_tax_exemption: string;
  tax_certificate: string;
  tax_object_code: string;
  gross_amount: string;
  deemed: string;
  rate: string;
  document_type: string;
  document_number: string;
  document_date: string | Date | null;
}

function bp21Item(r: Pph21Row, m: number, y: number, isBp26: boolean): string[] {
  const ind = "\t\t\t";
  const lines: string[] = [`\t\t<${isBp26 ? "BP26" : "Bp21"}>`];
  lines.push(el("TaxPeriodMonth", m, ind));
  lines.push(el("TaxPeriodYear", y, ind));
  lines.push(el("CounterpartTin", r.counterpart_tin || "-", ind));
  if (isBp26) {
    lines.push(el("CounterpartReceiptNumber", r.counterpart_receipt_number || "-", ind));
    lines.push(el("CounterpartName", r.counterpart_name, ind));
    lines.push(el("CounterpartCountry", r.counterpart_country || "USA", ind));
    lines.push(el("CounterpartAddress", r.counterpart_address || "", ind));
    lines.push(el("CounterpartDob", dateOnly(r.counterpart_dob), ind));
    lines.push(el("CounterpartBirthCity", r.counterpart_birth_city, ind));
    lines.push(el("CounterpartPassport", r.counterpart_passport || null, ind));
    lines.push(el("CounterpartKitas", r.counterpart_kitas || null, ind));
  } else {
    const tin = r.counterpart_tin.replace(/\D/g, "");
    lines.push(el("IDPlaceOfBusinessActivityOfIncomeRecipient", tin ? `${tin}000000` : null, ind));
    lines.push(el("StatusTaxExemption", r.status_tax_exemption || "", ind));
  }
  lines.push(el("TaxCertificate", r.tax_certificate || "N/A", ind));
  lines.push(el("TaxObjectCode", r.tax_object_code, ind));
  lines.push(el("Gross", fmt(dec(r.gross_amount)), ind));
  lines.push(el("Deemed", fmt(dec(r.deemed)), ind));
  lines.push(el("Rate", fmt(dec(r.rate)), ind));
  lines.push(el("Document", r.document_type || "CommercialInvoice", ind));
  lines.push(el("DocumentNumber", r.document_number || "", ind));
  lines.push(el("DocumentDate", dateOnly(r.document_date) ?? dateOnly(r.date), ind));
  if (!isBp26) lines.push(el("IDPlaceOfBusinessActivity", `${"0".repeat(22)}`, ind));
  lines.push(el("WithholdingDate", dateOnly(r.date), ind));
  lines.push(`\t\t</${isBp26 ? "BP26" : "Bp21"}>`);
  return lines;
}

interface UnifikasiRow {
  date: string | Date;
  tax_kind: string;
  tax_object: string;
  tax_object_code: string | null;
  base_amount: string;
  rate: string;
  counterpart_name: string;
  partner_npwp: string;
  document_number: string;
}

function bpuItem(r: UnifikasiRow, m: number, y: number, nonResident: boolean): string[] {
  const ind = "\t\t\t";
  const tag = nonResident ? "BPNR" : "Bpu";
  const tin = (r.partner_npwp || "").replace(/\D/g, "");
  const lines: string[] = [`\t\t<${tag}>`];
  lines.push(el("TaxPeriodMonth", m, ind));
  lines.push(el("TaxPeriodYear", y, ind));
  lines.push(el("CounterpartTin", r.partner_npwp || "-", ind));
  if (nonResident) {
    lines.push(el("CounterpartReceiptNumber", null, ind));
    lines.push(el("CounterpartName", r.counterpart_name, ind));
    lines.push(el("CounterpartCountry", "XXX", ind));
    lines.push(el("CounterpartAddress", "", ind));
    lines.push(el("CounterpartDob", null, ind));
    lines.push(el("CounterpartBirthCity", null, ind));
    lines.push(el("CounterpartPassport", null, ind));
    lines.push(el("CounterpartKitas", null, ind));
  } else {
    lines.push(el("IDPlaceOfBusinessActivityOfIncomeRecipient", tin ? `${tin}000000` : null, ind));
  }
  lines.push(el("TaxCertificate", "N/A", ind));
  lines.push(el("TaxObjectCode", r.tax_object_code || r.tax_object, ind));
  lines.push(el(nonResident ? "GrossIncome" : "TaxBase", fmt(dec(r.base_amount)), ind));
  lines.push(el("Deemed", "100", ind));
  lines.push(el("Rate", fmt(dec(r.rate)), ind));
  lines.push(el("Document", "CommercialInvoice", ind));
  lines.push(el("DocumentNumber", r.document_number || "", ind));
  lines.push(el("DocumentDate", dateOnly(r.date), ind));
  lines.push(el("GovTreasurerOpt", "N/A", ind));
  lines.push(el("SP2DNumber", null, ind));
  lines.push(el("WithholdingDate", dateOnly(r.date), ind));
  if (!nonResident) lines.push(el("IDPlaceOfBusinessActivity", "0".repeat(22), ind));
  lines.push(`\t\t</${tag}>`);
  return lines;
}

export async function buildCoretaxXml(
  db: Queryable,
  companyId: string,
  kind: string,
  month: string,
): Promise<{ xml: string; count: number }> {
  if (!(CORETAX_KINDS as readonly string[]).includes(kind)) throw new LedgerError("Invalid Coretax XML kind", 400);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new LedgerError("month must be YYYY-MM", 400);
  const k = kind as CoretaxKind;
  const { m, y } = period(month);
  const tin = await companyTin(db, companyId);
  const items: string[] = [];

  if (k === "BP21" || k === "BP26" || k === "BPNR") {
    const taxKinds = k === "BP21" ? ["PPH_21"] : ["PPH_26"];
    const r = await db.query<Pph21Row & { tax_kind: string }>(
      `SELECT number, date, tax_kind, counterpart_name, counterpart_tin, counterpart_country,
              counterpart_address, counterpart_dob, counterpart_birth_city, counterpart_passport,
              counterpart_kitas, counterpart_receipt_number, status_tax_exemption, tax_certificate,
              tax_object_code, gross_amount, deemed, rate, document_type, document_number, document_date
         FROM pph21_withholdings
        WHERE company_id = $1 AND status = 'POSTED'
          AND to_char(date, 'YYYY-MM') = $2 AND tax_kind = ANY($3)
        ORDER BY date, number`,
      [companyId, month, taxKinds],
    );
    for (const row of r.rows) {
      if (k === "BPNR") items.push(...bpnrFromPph26(row, m, y));
      else items.push(...bp21Item(row, m, y, k === "BP26"));
    }
  } else {
    // BPPU: PPh 23 + PPh 4(2)/15/22/24 (unifikasi), gabungan
    const pph23 = await db.query<UnifikasiRow>(
      `SELECT w.date, 'PPH_23' AS tax_kind, w.tax_object, NULL::text AS tax_object_code,
              w.base_amount, w.rate, w.counterpart_name, COALESCE(c.npwp, '') AS partner_npwp,
              w.number AS document_number
         FROM pph23_withholdings w
         LEFT JOIN contacts c ON c.id = w.contact_id
        WHERE w.company_id = $1 AND w.status = 'POSTED' AND to_char(w.date, 'YYYY-MM') = $2
        ORDER BY w.date, w.number`,
      [companyId, month],
    );
    const fin = await db.query<UnifikasiRow>(
      `SELECT w.date, w.tax_kind, w.tax_object, NULL::text AS tax_object_code,
              w.base_amount, w.rate, w.counterpart_name, COALESCE(c.npwp, '') AS partner_npwp,
              w.number AS document_number
         FROM pph_final_withholdings w
         LEFT JOIN contacts c ON c.id = w.contact_id
        WHERE w.company_id = $1 AND w.status = 'POSTED' AND to_char(w.date, 'YYYY-MM') = $2
        ORDER BY w.date, w.number`,
      [companyId, month],
    );
    for (const row of [...pph23.rows, ...fin.rows]) {
      items.push(...bpuItem(row, m, y, false));
    }
  }

  const xml = [
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`,
    `<${ROOT[k]} xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">`,
    `\t<TIN>${esc(tin)}</TIN>`,
    items.length ? `\t<${LIST[k]}>` : `\t<${LIST[k]}/>`,
    ...(items.length ? [...items, `\t</${LIST[k]}>`] : []),
    `</${ROOT[k]}>`,
  ].join("\n");
  return { xml: xml + "\n", count: items.filter((l) => l.startsWith(`\t\t<${ITEM[k]}`)).length };
}

function bpnrFromPph26(r: Pph21Row, m: number, y: number): string[] {
  const ind = "\t\t\t";
  const lines = [`\t\t<BPNR>`];
  lines.push(el("TaxPeriodMonth", m, ind));
  lines.push(el("TaxPeriodYear", y, ind));
  lines.push(el("CounterpartTin", r.counterpart_tin || "-", ind));
  lines.push(el("CounterpartReceiptNumber", r.counterpart_receipt_number || null, ind));
  lines.push(el("CounterpartName", r.counterpart_name, ind));
  lines.push(el("CounterpartCountry", r.counterpart_country || "XXX", ind));
  lines.push(el("CounterpartAddress", r.counterpart_address || "", ind));
  lines.push(el("CounterpartDob", dateOnly(r.counterpart_dob), ind));
  lines.push(el("CounterpartBirthCity", r.counterpart_birth_city, ind));
  lines.push(el("CounterpartPassport", r.counterpart_passport || null, ind));
  lines.push(el("CounterpartKitas", r.counterpart_kitas || null, ind));
  lines.push(el("TaxCertificate", r.tax_certificate || "N/A", ind));
  lines.push(el("TaxObjectCode", r.tax_object_code, ind));
  lines.push(el("GrossIncome", fmt(dec(r.gross_amount)), ind));
  lines.push(el("Deemed", fmt(dec(r.deemed)), ind));
  lines.push(el("Rate", fmt(dec(r.rate)), ind));
  lines.push(el("Document", r.document_type || "CommercialInvoice", ind));
  lines.push(el("DocumentNumber", r.document_number || "", ind));
  lines.push(el("DocumentDate", dateOnly(r.document_date) ?? dateOnly(r.date), ind));
  lines.push(el("GovTreasurerOpt", "N/A", ind));
  lines.push(el("SP2DNumber", null, ind));
  lines.push(el("WithholdingDate", dateOnly(r.date), ind));
  lines.push(`\t\t</BPNR>`);
  return lines;
}

export async function generateCoretaxExport(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  kind: string,
  month: string,
) {
  const { xml, count } = await buildCoretaxXml(db, ctx.companyId, kind, month);
  if (count === 0) throw new LedgerError(`No posted records for ${kind} in ${month}`, 400);
  const id = randomUUID();
  const filename = `${kind}_${month.replace("-", "")}.xml`;
  await db.query(
    `INSERT INTO coretax_exports (id, company_id, kind, month, filename, xml, record_count, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'GENERATED')`,
    [id, ctx.companyId, kind, month, filename, xml, count],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "GENERATE",
    entity: "coretax_export",
    entityId: id,
    detail: { kind, month, count },
  });
  return { id, kind, month, filename, recordCount: count, xml };
}

export async function markCoretaxUploaded(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const r = await db.query<{ id: string; kind: string; month: string; filename: string; record_count: number; status: string; uploaded_at: string | Date | null }>(
    `UPDATE coretax_exports SET status = 'IMPORTED', uploaded_at = now()
      WHERE id = $1 AND company_id = $2
      RETURNING id, kind, month, filename, record_count, status, uploaded_at`,
    [id, ctx.companyId],
  );
  if (!r.rows.length) throw new LedgerError("Coretax export not found", 404);
  const row = r.rows[0];
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "coretax_export",
    entityId: id,
    detail: { status: "IMPORTED" },
  });
  return {
    id: row.id,
    kind: row.kind,
    month: row.month,
    filename: row.filename,
    recordCount: row.record_count,
    status: row.status,
    uploadedAt: row.uploaded_at,
  };
}

// Validasi XML Coretax yang diunggah (dari DJP / hasil generate e-bupot).
export async function parseCoretaxXml(db: Queryable, ctx: { companyId: string; userId: string }, input: { xml?: string; filename?: string }) {
  const raw = typeof input?.xml === "string" ? input.xml.trim() : "";
  if (!raw) throw new LedgerError("xml required", 400);
  if (raw.length > 10_000_000) throw new LedgerError("xml too large", 413);
  const rootMatch = raw.match(/<([A-Za-z0-9_]+)[^>]*>/);
  const root = rootMatch ? rootMatch[1] : "";
  const kindEntry = (Object.entries(ROOT) as [CoretaxKind, string][]).find(([, tag]) => tag === root);
  if (!kindEntry) throw new LedgerError("Unsupported Coretax XML root element", 400);
  const kind = kindEntry[0];
  const tinMatch = raw.match(/<TIN>([^<]*)<\/TIN>/);
  const tin = (tinMatch?.[1] ?? "").replace(/\D/g, "");
  const own = await companyTin(db, ctx.companyId);
  if (tin && own && tin !== own) {
    throw new LedgerError("TIN in XML does not match company NPWP", 400);
  }
  const recordCount = (raw.match(new RegExp(`<${ITEM[kind]}>`, "g")) ?? []).length;
  const monthMatch = raw.match(/<TaxPeriodYear>(\d{4})<\/TaxPeriodYear>/);
  const monthNum = raw.match(/<TaxPeriodMonth>(\d{1,2})<\/TaxPeriodMonth>/);
  const month =
    monthMatch && monthNum
      ? `${monthMatch[1]}-${String(Number(monthNum[1])).padStart(2, "0")}`
      : new Date().toISOString().slice(0, 7);
  const id = randomUUID();
  const filename = (typeof input.filename === "string" && input.filename.trim()) || `${kind}_${month.replace("-", "")}.xml`;
  await db.query(
    `INSERT INTO coretax_exports (id, company_id, kind, month, filename, xml, record_count, status, uploaded_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'IMPORTED',now())`,
    [id, ctx.companyId, kind, month, filename, raw, recordCount],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "IMPORT",
    entity: "coretax_export",
    entityId: id,
    detail: { kind, month, recordCount, filename },
  });
  return { id, kind, month, filename, recordCount, status: "IMPORTED" };
}

export async function listCoretaxExports(db: Queryable, companyId: string, kind?: string, month?: string) {
  const where = ["company_id = $1"];
  const params: unknown[] = [companyId];
  if (kind) {
    if (!(CORETAX_KINDS as readonly string[]).includes(kind)) throw new LedgerError("Invalid Coretax XML kind", 400);
    params.push(kind);
    where.push(`kind = $${params.length}`);
  }
  if (month) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new LedgerError("month must be YYYY-MM", 400);
    params.push(month);
    where.push(`month = $${params.length}`);
  }
  const r = await db.query<{
    id: string; kind: string; month: string; filename: string; record_count: number;
    status: string; uploaded_at: string | Date | null; created_at: string | Date;
  }>(
    `SELECT id, kind, month, filename, record_count, status, uploaded_at, created_at
       FROM coretax_exports WHERE ${where.join(" AND ")} ORDER BY created_at DESC`,
    params,
  );
  return {
    data: r.rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      month: row.month,
      filename: row.filename,
      recordCount: row.record_count,
      status: row.status,
      uploadedAt: row.uploaded_at,
      createdAt: row.created_at,
    })),
  };
}

export async function getCoretaxExportXml(db: Queryable, companyId: string, id: string) {
  const r = await db.query<{ id: string; filename: string; xml: string }>(
    `SELECT id, filename, xml FROM coretax_exports WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Coretax export not found", 404);
  return r.rows[0];
}
