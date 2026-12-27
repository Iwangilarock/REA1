import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, LedgerError } from "../ledger.js";
import { getSettings } from "./settings.service.js";
import { getDelivery, getSalesInvoice, getSalesOrder } from "./sales.service.js";
import { getPurchaseInvoice, getPurchaseOrder } from "./purchasing.service.js";

export const PRINT_DOC_TYPES = [
  "SALES_INVOICE",
  "SALES_ORDER",
  "DELIVERY",
  "PURCHASE_INVOICE",
  "PURCHASE_ORDER",
] as const;
export type PrintDocType = (typeof PRINT_DOC_TYPES)[number];
const PAPER_SIZES = ["A4", "A5", "LETTER"];

const DOC_TITLES: Record<PrintDocType, string> = {
  SALES_INVOICE: "INVOICE",
  SALES_ORDER: "SALES ORDER",
  DELIVERY: "SURAT JALAN",
  PURCHASE_INVOICE: "PURCHASE INVOICE",
  PURCHASE_ORDER: "PURCHASE ORDER",
};

interface PrintTemplateRow {
  id: string;
  company_id: string;
  doc_type: PrintDocType;
  name: string;
  header_text: string;
  footer_text: string;
  paper_size: string;
  copy_count: number;
  show_tax: boolean;
  show_signature: boolean;
  is_default: boolean;
  created_at: string | Date;
  updated_at: string | Date;
}

export interface PrintTemplateJson {
  id: string;
  docType: PrintDocType;
  name: string;
  headerText: string;
  footerText: string;
  paperSize: string;
  copyCount: number;
  showTax: boolean;
  showSignature: boolean;
  isDefault: boolean;
  updatedAt: string | Date;
}

export interface PrintTemplateInput {
  docType?: string;
  name?: string;
  headerText?: string;
  footerText?: string;
  paperSize?: string;
  copyCount?: number | string;
  showTax?: boolean;
  showSignature?: boolean;
  isDefault?: boolean;
}

function printTemplateJson(r: PrintTemplateRow): PrintTemplateJson {
  return {
    id: r.id,
    docType: r.doc_type,
    name: r.name,
    headerText: r.header_text,
    footerText: r.footer_text,
    paperSize: r.paper_size,
    copyCount: r.copy_count,
    showTax: Boolean(r.show_tax),
    showSignature: Boolean(r.show_signature),
    isDefault: Boolean(r.is_default),
    updatedAt: r.updated_at,
  };
}

function checkDocType(value: unknown): PrintDocType {
  const t = String(value ?? "").trim().toUpperCase();
  if (!(PRINT_DOC_TYPES as readonly string[]).includes(t)) throw new LedgerError("Invalid doc type", 400);
  return t as PrintDocType;
}

function checkPaperSize(value: unknown): string {
  const s = String(value ?? "").trim().toUpperCase();
  if (!PAPER_SIZES.includes(s)) throw new LedgerError("Invalid paper size", 400);
  return s;
}

function checkCopyCount(value: unknown): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 5) throw new LedgerError("copyCount must be 1..5", 400);
  return n;
}

async function templateRow(db: Queryable, companyId: string, id: string): Promise<PrintTemplateRow> {
  const r = await db.query<PrintTemplateRow>(
    `SELECT id, company_id, doc_type, name, header_text, footer_text, paper_size, copy_count,
            show_tax, show_signature, is_default, created_at, updated_at
       FROM print_templates WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  const row = r.rows[0];
  if (!row) throw new LedgerError("Print template not found", 404);
  return row;
}

export async function listPrintTemplates(db: Queryable, companyId: string, docType?: string) {
  const dt = docType ? checkDocType(docType) : null;
  const r = await db.query<PrintTemplateRow>(
    `SELECT id, company_id, doc_type, name, header_text, footer_text, paper_size, copy_count,
            show_tax, show_signature, is_default, created_at, updated_at
       FROM print_templates
      WHERE company_id = $1 AND ($2::text IS NULL OR doc_type = $2)
      ORDER BY doc_type, name`,
    [companyId, dt],
  );
  return { data: r.rows.map(printTemplateJson) };
}

export async function createPrintTemplate(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: PrintTemplateInput,
) {
  const docType = checkDocType(body?.docType);
  const name = String(body?.name ?? "").trim();
  if (!name) throw new LedgerError("name required", 400);
  const dup = await db.query(
    `SELECT 1 FROM print_templates WHERE company_id = $1 AND doc_type = $2 AND name = $3`,
    [ctx.companyId, docType, name],
  );
  if (dup.rows.length) throw new LedgerError("Print template name already exists", 400);
  const paperSize = body.paperSize === undefined ? "A4" : checkPaperSize(body.paperSize);
  const copyCount = body.copyCount === undefined ? 1 : checkCopyCount(body.copyCount);
  const isDefault = Boolean(body.isDefault);
  if (isDefault) {
    await db.query(`UPDATE print_templates SET is_default = false WHERE company_id = $1 AND doc_type = $2`, [
      ctx.companyId,
      docType,
    ]);
  }
  const id = randomUUID();
  await db.query(
    `INSERT INTO print_templates
       (id, company_id, doc_type, name, header_text, footer_text, paper_size, copy_count, show_tax, show_signature, is_default)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      id, ctx.companyId, docType, name,
      String(body.headerText ?? ""), String(body.footerText ?? ""),
      paperSize, copyCount,
      body.showTax === undefined ? true : Boolean(body.showTax),
      body.showSignature === undefined ? true : Boolean(body.showSignature),
      isDefault,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "CREATE", entity: "print_template", entityId: id,
    detail: { docType, name, isDefault },
  });
  return printTemplateJson(await templateRow(db, ctx.companyId, id));
}

export async function updatePrintTemplate(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: PrintTemplateInput,
) {
  const cur = await templateRow(db, ctx.companyId, id);
  const name = body.name === undefined ? cur.name : String(body.name ?? "").trim();
  if (!name) throw new LedgerError("name required", 400);
  if (name !== cur.name) {
    const dup = await db.query(
      `SELECT 1 FROM print_templates WHERE company_id = $1 AND doc_type = $2 AND name = $3 AND id <> $4`,
      [ctx.companyId, cur.doc_type, name, id],
    );
    if (dup.rows.length) throw new LedgerError("Print template name already exists", 400);
  }
  const paperSize = body.paperSize === undefined ? cur.paper_size : checkPaperSize(body.paperSize);
  const copyCount = body.copyCount === undefined ? cur.copy_count : checkCopyCount(body.copyCount);
  const headerText = body.headerText === undefined ? cur.header_text : String(body.headerText ?? "");
  const footerText = body.footerText === undefined ? cur.footer_text : String(body.footerText ?? "");
  const showTax = body.showTax === undefined ? Boolean(cur.show_tax) : Boolean(body.showTax);
  const showSignature = body.showSignature === undefined ? Boolean(cur.show_signature) : Boolean(body.showSignature);
  const isDefault = body.isDefault === undefined ? Boolean(cur.is_default) : Boolean(body.isDefault);
  if (isDefault) {
    await db.query(
      `UPDATE print_templates SET is_default = false WHERE company_id = $1 AND doc_type = $2 AND id <> $3`,
      [ctx.companyId, cur.doc_type, id],
    );
  }
  await db.query(
    `UPDATE print_templates
        SET name = $1, header_text = $2, footer_text = $3, paper_size = $4, copy_count = $5,
            show_tax = $6, show_signature = $7, is_default = $8, updated_at = now()
      WHERE id = $9 AND company_id = $10`,
    [name, headerText, footerText, paperSize, copyCount, showTax, showSignature, isDefault, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "UPDATE", entity: "print_template", entityId: id,
    detail: { name, isDefault },
  });
  return printTemplateJson(await templateRow(db, ctx.companyId, id));
}

export async function setDefaultPrintTemplate(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const cur = await templateRow(db, ctx.companyId, id);
  await db.query(
    `UPDATE print_templates SET is_default = (id = $1) WHERE company_id = $2 AND doc_type = $3`,
    [id, ctx.companyId, cur.doc_type],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "UPDATE", entity: "print_template", entityId: id,
    detail: { isDefault: true, docType: cur.doc_type },
  });
  return printTemplateJson(await templateRow(db, ctx.companyId, id));
}

export async function deletePrintTemplate(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const cur = await templateRow(db, ctx.companyId, id);
  await db.query(`DELETE FROM print_templates WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "DELETE", entity: "print_template", entityId: id,
    detail: { name: cur.name, docType: cur.doc_type },
  });
  return { deleted: true, id };
}

async function resolveTemplate(
  db: Queryable,
  companyId: string,
  docType: PrintDocType,
  templateId?: string,
): Promise<PrintTemplateRow | null> {
  if (templateId) {
    const row = await templateRow(db, companyId, templateId);
    if (row.doc_type !== docType) throw new LedgerError("Print template doc type mismatch", 400);
    return row;
  }
  const r = await db.query<PrintTemplateRow>(
    `SELECT id, company_id, doc_type, name, header_text, footer_text, paper_size, copy_count,
            show_tax, show_signature, is_default, created_at, updated_at
       FROM print_templates
      WHERE company_id = $1 AND doc_type = $2 AND is_default = true
      ORDER BY updated_at DESC LIMIT 1`,
    [companyId, docType],
  );
  return r.rows[0] ?? null;
}

function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const amountFmt = new Intl.NumberFormat("id-ID", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function amount(value: unknown): string {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? amountFmt.format(n) : esc(value);
}

function qtyFmt(value: unknown): string {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) return esc(value);
  return new Intl.NumberFormat("id-ID", { maximumFractionDigits: 4 }).format(n);
}

interface PrintDoc {
  number: string;
  date: string;
  partner: string;
  partnerLabel: string;
  status: string;
  memo: string;
  lines: Array<Record<string, unknown>>;
  subtotal: string;
  tax: string | null;
  total: string;
  fob?: string;
  deliveryTermName?: string | null;
}

async function loadDoc(db: Queryable, companyId: string, docType: PrintDocType, id: string): Promise<PrintDoc> {
  if (docType === "SALES_INVOICE") {
    const inv = await getSalesInvoice(db, companyId, id);
    const subtotal = inv.total;
    const tax = inv.tax_amount;
    return {
      number: inv.number, date: inv.date, partner: inv.customer_name, partnerLabel: "Kepada",
      status: inv.status, memo: inv.memo, lines: inv.lines,
      subtotal, tax, total: fmtSum(subtotal, tax),
      fob: inv.fob, deliveryTermName: inv.delivery_term_name,
    };
  }
  if (docType === "SALES_ORDER") {
    const so = await getSalesOrder(db, companyId, id);
    return {
      number: so.number, date: so.date, partner: so.customer_name, partnerLabel: "Kepada",
      status: so.status, memo: so.memo, lines: so.lines,
      subtotal: so.total, tax: null, total: so.total,
      fob: so.fob, deliveryTermName: so.delivery_term_name,
    };
  }
  if (docType === "DELIVERY") {
    const d = await getDelivery(db, companyId, id);
    const so = await db.query<{ customer_name: string; fob: string; delivery_term_name: string | null }>(
      `SELECT so.customer_name, so.fob, dt.name AS delivery_term_name
         FROM sales_orders so
         LEFT JOIN delivery_terms dt ON dt.id = so.delivery_term_id
        WHERE so.id = $1 AND so.company_id = $2`,
      [d.so_id, companyId],
    );
    return {
      number: d.number, date: d.date, partner: so.rows[0]?.customer_name ?? "", partnerLabel: "Kepada",
      status: d.status, memo: d.memo, lines: d.lines,
      subtotal: d.total, tax: null, total: d.total,
      fob: so.rows[0]?.fob ?? "", deliveryTermName: so.rows[0]?.delivery_term_name ?? null,
    };
  }
  if (docType === "PURCHASE_ORDER") {
    const po = await getPurchaseOrder(db, companyId, id);
    return {
      number: po.number, date: po.date, partner: po.supplier_name, partnerLabel: "Dari",
      status: po.status, memo: po.memo, lines: po.lines,
      subtotal: po.total, tax: null, total: po.total,
    };
  }
  const inv = await getPurchaseInvoice(db, companyId, id);
  return {
    number: inv.number, date: inv.date, partner: inv.supplier_name, partnerLabel: "Dari",
    status: inv.status, memo: inv.memo, lines: inv.lines,
    subtotal: inv.total, tax: inv.tax_amount, total: fmtSum(inv.total, inv.tax_amount),
  };
}

function fmtSum(a: string, b: string): string {
  const n = Number(a ?? 0) + Number(b ?? 0);
  return Number.isFinite(n) ? n.toFixed(4) : "0.0000";
}

export interface RenderResult {
  docType: PrintDocType;
  number: string;
  title: string;
  template: PrintTemplateJson | null;
  html: string;
}

export async function renderDocument(
  db: Queryable,
  companyId: string,
  docTypeRaw: string,
  docId: string,
  templateId?: string,
): Promise<RenderResult> {
  const docType = checkDocType(docTypeRaw);
  const tpl = await resolveTemplate(db, companyId, docType, templateId);
  const settings = await getSettings(db, companyId);
  const doc = await loadDoc(db, companyId, docType, docId);
  const title = DOC_TITLES[docType];

  const paperSize = tpl?.paper_size ?? "A4";
  const copyCount = tpl?.copy_count ?? 1;
  const showTax = tpl?.show_tax ?? true;
  const showSignature = tpl?.show_signature ?? true;
  const headerText = tpl?.header_text ?? "";
  const footerText = tpl?.footer_text || settings.invoiceFooter || "";

  const companyLines = [settings.companyName, settings.address, settings.phone, settings.email, settings.npwp ? `NPWP: ${settings.npwp}` : ""]
    .map((s) => String(s ?? "").trim())
    .filter(Boolean);

  const metaRows: [string, string][] = [
    ["Nomor", doc.number],
    ["Tanggal", doc.date],
    [doc.partnerLabel, doc.partner],
    ["Status", doc.status],
  ];
  if (doc.deliveryTermName) metaRows.push(["Syarat Pengiriman", doc.deliveryTermName]);
  if (doc.fob) metaRows.push(["FOB", doc.fob]);
  if (doc.memo) metaRows.push(["Memo", doc.memo]);

  const lineRows = (doc.lines ?? [])
    .map((l, i) => {
      const attrs = Array.isArray(l.attributes) ? (l.attributes as Array<Record<string, unknown>>) : [];
      const attrHtml = attrs.length
        ? `<div class="line-attr">${attrs
            .map((a) => `${esc(a.name)}: ${esc(a.value)}`)
            .join(" · ")}</div>`
        : "";
      return `<tr>
        <td class="c">${i + 1}</td>
        <td>${esc(l.description)}${attrHtml}</td>
        <td class="num">${qtyFmt(l.qty)}</td>
        <td class="num">${amount(l.unit_price)}</td>
        <td class="num">${amount(l.amount)}</td>
      </tr>`;
    })
    .join("");

  const totals = [
    `<tr><td>Subtotal</td><td class="num">${amount(doc.subtotal)}</td></tr>`,
  ];
  if (showTax && doc.tax !== null) totals.push(`<tr><td>Pajak</td><td class="num">${amount(doc.tax)}</td></tr>`);
  totals.push(`<tr><td><b>Total</b></td><td class="num"><b>${amount(doc.total)}</b></td></tr>`);

  const signature = showSignature
    ? `<table class="sign"><tr>
        <td>Dibuat oleh<br /><div class="space"></div>(_______________)</td>
        <td>Disetujui oleh<br /><div class="space"></div>(_______________)</td>
        <td>${esc(doc.partnerLabel === "Dari" ? "Pemasok" : "Pelanggan")}<br /><div class="space"></div>${esc(doc.partner)}</td>
      </tr></table>`
    : "";

  const sheet = `
<div class="sheet">
  ${copyCount > 1 ? `<div class="copy">Lembar 1 / ${copyCount}</div>` : ""}
  <div class="header">
    <div>
      <h1>${esc(title)}</h1>
      <div class="company">
        ${companyLines.map((l) => `<div>${esc(l)}</div>`).join("")}
        ${headerText ? `<div class="note">${esc(headerText)}</div>` : ""}
      </div>
    </div>
  </div>
  <table class="meta">
    ${metaRows.map(([k, v]) => `<tr><td class="k">${esc(k)}</td><td>: ${esc(v)}</td></tr>`).join("")}
  </table>
  <table class="lines">
    <thead><tr><th class="c">No</th><th>Deskripsi</th><th class="num">Qty</th><th class="num">Harga Satuan</th><th class="num">Jumlah</th></tr></thead>
    <tbody>${lineRows}</tbody>
  </table>
  <table class="totals">${totals.join("")}</table>
  ${signature}
  ${footerText ? `<div class="footer">${esc(footerText)}</div>` : ""}
</div>`;

  // copyCount > 1: repeat the sheet, labeling each copy.
  const sheets: string[] = [];
  for (let i = 0; i < copyCount; i++) {
    sheets.push(copyCount > 1 ? sheet.replace(`Lembar 1 / ${copyCount}`, `Lembar ${i + 1} / ${copyCount}`) : sheet);
  }

  const html = `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="utf-8" />
<title>${esc(title)} ${esc(doc.number)}</title>
<style>
@page { size: ${paperSize}; margin: 10mm; }
body { font-family: Arial, Helvetica, sans-serif; font-size: 12px; color: #111; margin: 0; }
.sheet { page-break-after: always; }
.sheet:last-child { page-break-after: auto; }
h1 { font-size: 16px; margin: 0 0 6px; letter-spacing: 1px; }
.company div { line-height: 1.35; }
.company .note { margin-top: 4px; white-space: pre-wrap; }
.copy { font-size: 10px; color: #666; margin-bottom: 4px; }
table.meta { margin: 12px 0; border-collapse: collapse; }
table.meta td { padding: 1px 4px 1px 0; vertical-align: top; }
table.meta td.k { width: 140px; }
table.lines { width: 100%; border-collapse: collapse; margin-top: 8px; }
table.lines th, table.lines td { border: 1px solid #333; padding: 4px 6px; }
table.lines .c, table.meta .c { text-align: center; }
table.lines .num { text-align: right; white-space: nowrap; }
.line-attr { font-size: 10px; color: #555; margin-top: 2px; }
table.totals { margin-top: 8px; margin-left: auto; border-collapse: collapse; }
table.totals td { padding: 2px 8px; }
table.totals td.num { text-align: right; white-space: nowrap; }
table.sign { margin-top: 36px; width: 100%; border-collapse: collapse; }
table.sign td { width: 33%; text-align: center; font-size: 11px; vertical-align: top; }
table.sign .space { height: 56px; }
.footer { margin-top: 16px; font-size: 10px; color: #444; white-space: pre-wrap; }
</style>
</head>
<body>${sheets.join("")}</body>
</html>`;

  return {
    docType,
    number: doc.number,
    title,
    template: tpl ? printTemplateJson(tpl) : null,
    html,
  };
}
