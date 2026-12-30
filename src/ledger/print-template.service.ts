import { randomUUID } from "node:crypto";
import { toSVG as bwipToSVG } from "bwip-js";
import type { Queryable } from "../db.js";
import { audit, LedgerError } from "../ledger.js";
import { getSettings, getTaxProfileCompleteness } from "./settings.service.js";
import { getDelivery, getSalesInvoice, getSalesOrder } from "./sales.service.js";
import { getPurchaseInvoice, getPurchaseOrder } from "./purchasing.service.js";
import { getTaxInvoice } from "./tax.service.js";
import { getPph23Withholding, pph211721a1Detail } from "./pph23.service.js";

export const PRINT_DOC_TYPES = [
  "SALES_INVOICE",
  "SALES_ORDER",
  "DELIVERY",
  "PURCHASE_INVOICE",
  "PURCHASE_ORDER",
  "TAX_INVOICE",
  "PPH21_BUPOT",
  "PPH23_BUPOT",
] as const;
export type PrintDocType = (typeof PRINT_DOC_TYPES)[number];
const PAPER_SIZES = ["A4", "A5", "LETTER", "F4"];
// CSS @page has no named "F4"; emit explicit dimensions.
const PAPER_CSS: Record<string, string> = { A4: "A4", A5: "A5", LETTER: "LETTER", F4: "215mm 330mm" };

export const PRINT_LAYOUT_TYPES = ["TEXT", "IMAGE", "TABLE", "QR", "BARCODE", "SECTION"] as const;
export type PrintLayoutType = (typeof PRINT_LAYOUT_TYPES)[number];
export const PRINT_LAYOUT_PLACEMENTS = ["HEADER", "BODY", "FOOTER"] as const;
export type PrintLayoutPlacement = (typeof PRINT_LAYOUT_PLACEMENTS)[number];
export const PRINT_TABLE_COLUMNS = [
  "no", "description", "qty", "unitPrice", "amount",
  "taxCodeRef", "unit", "attributes", "taxRate", "discount",
] as const;
export const PRINT_SECTION_PARTS = [
  "title", "lines", "otherCosts", "subtotal", "tax", "withholding", "total",
] as const;
export type PrintSectionPart = (typeof PRINT_SECTION_PARTS)[number];
export const PRINT_PREVIEW_DOC_TYPES = ["SALES_INVOICE", "PURCHASE_INVOICE"] as const;

export interface PrintLayoutElement {
  type: PrintLayoutType;
  text: string;
  placement: PrintLayoutPlacement;
  fontSize: number;
  bold: boolean;
  align: "LEFT" | "CENTER" | "RIGHT";
  border: boolean;
  width: number;
  height: number;
  columns: string[];
  // F225: elemen SECTION (bagian dokumen bernomor) — urutan bagian = rakitan
  // blok cetakan oleh renderDocument; bagian yang tak dipilih tak digambar.
  parts?: PrintSectionPart[];
}

const DOC_TITLES: Record<PrintDocType, string> = {
  SALES_INVOICE: "INVOICE",
  SALES_ORDER: "SALES ORDER",
  DELIVERY: "SURAT JALAN",
  PURCHASE_INVOICE: "PURCHASE INVOICE",
  PURCHASE_ORDER: "PURCHASE ORDER",
  TAX_INVOICE: "FAKTUR PAJAK",
  PPH21_BUPOT: "BUKTI POTONG PPh 21",
  PPH23_BUPOT: "BUKTI POTONG PPh 23",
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
  layout: PrintLayoutElement[] | string | null;
  allowed_user_ids?: string[] | string | null;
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
  layout: PrintLayoutElement[];
  allowedUserIds: string[];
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
  layout?: unknown;
  allowedUserIds?: unknown;
}

function allowedUsersOf(r: PrintTemplateRow): string[] {
  if (Array.isArray(r.allowed_user_ids)) return r.allowed_user_ids.map(String);
  if (typeof r.allowed_user_ids === "string") {
    try {
      const parsed = JSON.parse(r.allowed_user_ids);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function layoutOf(r: PrintTemplateRow): PrintLayoutElement[] {
  if (Array.isArray(r.layout)) return r.layout;
  if (typeof r.layout === "string") {
    try {
      const parsed = JSON.parse(r.layout);
      return Array.isArray(parsed) ? (parsed as PrintLayoutElement[]) : [];
    } catch {
      return [];
    }
  }
  return [];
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
    layout: layoutOf(r),
    allowedUserIds: allowedUsersOf(r),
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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function checkAllowedUserIds(db: Queryable, companyId: string, value: unknown): Promise<string[]> {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new LedgerError("Invalid user id", 400);
  const ids: string[] = [];
  for (const raw of value) {
    const id = String(raw ?? "").trim();
    if (!UUID_RE.test(id)) throw new LedgerError("Invalid user id", 400);
    if (!ids.includes(id)) ids.push(id);
  }
  if (ids.length) {
    const r = await db.query(
      `SELECT user_id FROM memberships WHERE company_id = $1 AND user_id = ANY($2::uuid[])`,
      [companyId, ids],
    );
    if (r.rows.length !== ids.length) throw new LedgerError("User not found", 400);
  }
  return ids;
}

function canViewTemplate(r: PrintTemplateRow, viewer?: { userId: string; role: string }): boolean {
  if (!viewer) return true;
  const allowed = allowedUsersOf(r);
  if (!allowed.length) return true;
  if (viewer.role === "OWNER" || viewer.role === "ADMIN") return true;
  return allowed.includes(viewer.userId);
}

function checkLayout(value: unknown): PrintLayoutElement[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new LedgerError("Invalid layout: must be an array", 400);
  if (value.length > 30) throw new LedgerError("Invalid layout: max 30 elements", 400);
  return value.map((raw, idx) => {
    const e = (raw ?? {}) as Record<string, unknown>;
    const n = idx + 1;
    const type = String(e.type ?? "").trim().toUpperCase();
    if (!(PRINT_LAYOUT_TYPES as readonly string[]).includes(type)) {
      throw new LedgerError(`Invalid layout: element ${n} type`, 400);
    }
    const text = String(e.text ?? "").trim();
    if (type !== "TABLE" && type !== "SECTION" && !text) throw new LedgerError(`Invalid layout: element ${n} text required`, 400);
    if (text.length > 2000) throw new LedgerError(`Invalid layout: element ${n} text too long`, 400);
    if (type === "IMAGE" && !/^(https?:\/\/|data:image\/)/i.test(text)) {
      throw new LedgerError(`Invalid layout: element ${n} image url must be http(s) or data:image`, 400);
    }
    let parts: PrintSectionPart[] | undefined;
    if (type === "SECTION") {
      const rawParts = e.parts === undefined ? [...PRINT_SECTION_PARTS] : e.parts;
      if (!Array.isArray(rawParts) || rawParts.length === 0) {
        throw new LedgerError(`Invalid layout: element ${n} parts required`, 400);
      }
      for (const p of rawParts) {
        if (!(PRINT_SECTION_PARTS as readonly string[]).includes(String(p))) {
          throw new LedgerError(`Invalid layout: element ${n} part ${String(p)}`, 400);
        }
      }
      parts = [...new Set(rawParts.map((p) => String(p) as PrintSectionPart))];
    } else if (e.parts !== undefined) {
      throw new LedgerError(`Invalid layout: element ${n} parts only for SECTION`, 400);
    }
    const placement = String(e.placement ?? "BODY").trim().toUpperCase();
    if (!(PRINT_LAYOUT_PLACEMENTS as readonly string[]).includes(placement)) {
      throw new LedgerError(`Invalid layout: element ${n} placement`, 400);
    }
    const fontSize = e.fontSize === undefined ? 12 : Number(e.fontSize);
    if (!Number.isInteger(fontSize) || fontSize < 6 || fontSize > 80) {
      throw new LedgerError(`Invalid layout: element ${n} fontSize must be integer 6..80`, 400);
    }
    const align = String(e.align ?? "LEFT").trim().toUpperCase();
    if (!["LEFT", "CENTER", "RIGHT"].includes(align)) {
      throw new LedgerError(`Invalid layout: element ${n} align`, 400);
    }
    const width = e.width === undefined ? 100 : Number(e.width);
    if (!Number.isFinite(width) || width < 1 || width > 100) {
      throw new LedgerError(`Invalid layout: element ${n} width must be 1..100`, 400);
    }
    const height = e.height === undefined ? 80 : Number(e.height);
    if (!Number.isFinite(height) || height < 10 || height > 400) {
      throw new LedgerError(`Invalid layout: element ${n} height must be 10..400`, 400);
    }
    let columns: string[] = [];
    if (type === "TABLE") {
      const rawCols = e.columns === undefined ? [...PRINT_TABLE_COLUMNS] : e.columns;
      if (!Array.isArray(rawCols) || rawCols.length === 0) {
        throw new LedgerError(`Invalid layout: element ${n} columns required`, 400);
      }
      for (const c of rawCols) {
        if (!(PRINT_TABLE_COLUMNS as readonly string[]).includes(String(c))) {
          throw new LedgerError(`Invalid layout: element ${n} column ${String(c)}`, 400);
        }
      }
      columns = [...new Set(rawCols.map((c) => String(c)))];
    }
    return {
      type: type as PrintLayoutType,
      text,
      placement: placement as PrintLayoutPlacement,
      fontSize,
      bold: Boolean(e.bold),
      align: align as PrintLayoutElement["align"],
      border: Boolean(e.border),
      width,
      height,
      columns,
      ...(parts ? { parts } : {}),
    };
  });
}

async function templateRow(db: Queryable, companyId: string, id: string): Promise<PrintTemplateRow> {
  const r = await db.query<PrintTemplateRow>(
    `SELECT id, company_id, doc_type, name, header_text, footer_text, paper_size, copy_count,
            show_tax, show_signature, is_default, layout, allowed_user_ids, created_at, updated_at
       FROM print_templates WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  const row = r.rows[0];
  if (!row) throw new LedgerError("Print template not found", 404);
  return row;
}

export async function listPrintTemplates(
  db: Queryable,
  companyId: string,
  docType?: string,
  viewer?: { userId: string; role: string },
) {
  const dt = docType ? checkDocType(docType) : null;
  const r = await db.query<PrintTemplateRow>(
    `SELECT id, company_id, doc_type, name, header_text, footer_text, paper_size, copy_count,
            show_tax, show_signature, is_default, layout, allowed_user_ids, created_at, updated_at
       FROM print_templates
      WHERE company_id = $1 AND ($2::text IS NULL OR doc_type = $2)
      ORDER BY doc_type, name`,
    [companyId, dt],
  );
  return { data: r.rows.filter((row) => canViewTemplate(row, viewer)).map(printTemplateJson) };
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
  const layout = checkLayout(body.layout);
  const allowedUserIds = await checkAllowedUserIds(db, ctx.companyId, body.allowedUserIds);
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
       (id, company_id, doc_type, name, header_text, footer_text, paper_size, copy_count, show_tax, show_signature, is_default, layout, allowed_user_ids)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      id, ctx.companyId, docType, name,
      String(body.headerText ?? ""), String(body.footerText ?? ""),
      paperSize, copyCount,
      body.showTax === undefined ? true : Boolean(body.showTax),
      body.showSignature === undefined ? true : Boolean(body.showSignature),
      isDefault,
      JSON.stringify(layout),
      JSON.stringify(allowedUserIds),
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
  const layout = body.layout === undefined ? layoutOf(cur) : checkLayout(body.layout);
  const allowedUserIds = body.allowedUserIds === undefined
    ? allowedUsersOf(cur)
    : await checkAllowedUserIds(db, ctx.companyId, body.allowedUserIds);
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
            show_tax = $6, show_signature = $7, is_default = $8, layout = $9, allowed_user_ids = $10,
            updated_at = now()
      WHERE id = $11 AND company_id = $12`,
    [name, headerText, footerText, paperSize, copyCount, showTax, showSignature, isDefault, JSON.stringify(layout),
      JSON.stringify(allowedUserIds), id, ctx.companyId],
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

// F225: pratinjau layout dengan data dokumen contoh (dokumen terbaru) agar
// editor bisa melihat hasil tanpa harus membuka dokumen asli; tidak disimpan.
export async function previewPrintTemplate(
  db: Queryable,
  companyId: string,
  docTypeRaw: string,
  layoutRaw: unknown,
  viewer?: { userId: string; role: string },
): Promise<RenderResult> {
  const docType = checkDocType(docTypeRaw);
  if (!(PRINT_PREVIEW_DOC_TYPES as readonly string[]).includes(docType)) {
    throw new LedgerError("Preview only supported for SALES_INVOICE and PURCHASE_INVOICE", 400);
  }
  const layout = checkLayout(layoutRaw);
  const table = docType === "SALES_INVOICE" ? "sales_invoices" : "purchase_invoices";
  const picked = await db.query<{ id: string }>(
    `SELECT id FROM ${table} WHERE company_id = $1 ORDER BY date DESC, created_at DESC LIMIT 1`,
    [companyId],
  );
  const docId = picked.rows[0]?.id;
  if (!docId) throw new LedgerError("No document available for preview", 404);
  const tpl: PrintTemplateRow = {
    id: "preview",
    company_id: companyId,
    doc_type: docType,
    name: "Pratinjau",
    header_text: "",
    footer_text: "",
    paper_size: "A4",
    copy_count: 1,
    show_tax: true,
    show_signature: true,
    is_default: false,
    layout,
    allowed_user_ids: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  return renderDocument(db, companyId, docType, docId, undefined, viewer, tpl);
}

async function resolveTemplate(
  db: Queryable,
  companyId: string,
  docType: PrintDocType,
  templateId?: string,
  viewer?: { userId: string; role: string },
): Promise<PrintTemplateRow | null> {
  if (templateId) {
    const row = await templateRow(db, companyId, templateId);
    if (row.doc_type !== docType) throw new LedgerError("Print template doc type mismatch", 400);
    if (!canViewTemplate(row, viewer)) throw new LedgerError("No access to print template", 403);
    return row;
  }
  const r = await db.query<PrintTemplateRow>(
    `SELECT id, company_id, doc_type, name, header_text, footer_text, paper_size, copy_count,
            show_tax, show_signature, is_default, layout, allowed_user_ids, created_at, updated_at
       FROM print_templates
      WHERE company_id = $1 AND doc_type = $2 AND is_default = true
      ORDER BY updated_at DESC LIMIT 1`,
    [companyId, docType],
  );
  const row = r.rows[0] ?? null;
  return row && canViewTemplate(row, viewer) ? row : null;
}

function esc(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const amountFmts: Record<string, Intl.NumberFormat> = {
  ID: new Intl.NumberFormat("id-ID", { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
  EN: new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
};
const qtyFmts: Record<string, Intl.NumberFormat> = {
  ID: new Intl.NumberFormat("id-ID", { maximumFractionDigits: 4 }),
  EN: new Intl.NumberFormat("en-US", { maximumFractionDigits: 4 }),
};

function checkDecimalFormat(value: string | undefined): "ID" | "EN" {
  return value === "EN" ? "EN" : "ID";
}

function amount(value: unknown, decimalFormat: "ID" | "EN" = "ID"): string {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? amountFmts[decimalFormat].format(n) : esc(value);
}

function qtyFmt(value: unknown, decimalFormat: "ID" | "EN" = "ID"): string {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) return esc(value);
  return qtyFmts[decimalFormat].format(n);
}

function displayDate(value: unknown, dateFormat: string): string {
  const s = value instanceof Date ? value.toISOString().slice(0, 10) : String(value ?? "");
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return s;
  return dateFormat === "DD/MM/YYYY" ? `${m[3]}/${m[2]}/${m[1]}` : `${m[1]}-${m[2]}-${m[3]}`;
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
  fobTermName?: string | null;
  deliveryTermName?: string | null;
  // F211: data tambahan khusus Faktur Pajak.
  tax_invoice_no?: string;
  so_number?: string;
  partner_npwp?: string;
  partner_address?: string;
  transaction_code?: string;
  creditable?: boolean;
  direction?: string;
  dpp?: string;
  ppn?: string;
  ppnbm?: string;
  // F225: biaya lainnya (faktur penjualan) & potongan untuk bagian cetakan.
  otherCosts?: Array<{ description: string; amount: string }>;
  withholding?: string | null;
  // F236: data Bukti Potong PPh 21 (Formulir 1721-A1).
  bupot?: {
    year: string; months: number; idNumber: string; position: string; address: string; ptkpStatus: string;
    gross: string; biayaJabatan: string; pension: string; bpjsHealth: string;
    netIncome: string; ptkp: string; pkp: string;
    taxWithheld: string; taxAnnual: string; taxDifference: string; net: string;
  };
  // F237: data Bukti Potong PPh 23 (e-Bupot / BPPU).
  bupot23?: {
    type: string; taxObject: string; taxObjectCode: string;
    baseAmount: string; rate: string; amount: string; npwp: string;
  };
}

async function loadDoc(db: Queryable, companyId: string, docType: PrintDocType, id: string): Promise<PrintDoc> {
  if (docType === "SALES_INVOICE") {
    const inv = await getSalesInvoice(db, companyId, id);
    const subtotal = inv.total;
    const tax = inv.tax_amount;
    // F228: NSFP faktur pajak keluaran tertaut & nomor PO untuk cetakan faktur penjualan.
    const ref = await db.query<{ tax_invoice_no: string | null; so_number: string | null }>(
      `SELECT (SELECT t.tax_invoice_no FROM tax_invoices t
                WHERE t.company_id = $1 AND t.sales_invoice_id = $2 AND t.direction = 'OUT'
                  AND t.status = 'POSTED' AND COALESCE(t.is_down_payment, false) = false
                ORDER BY t.created_at DESC, t.number DESC LIMIT 1) AS tax_invoice_no,
              (SELECT so.number FROM sales_orders so
                WHERE so.company_id = $1 AND so.id = $3) AS so_number`,
      [companyId, id, inv.so_id ?? null],
    );
    return {
      number: inv.number, date: inv.date, partner: inv.customer_name, partnerLabel: "Kepada",
      status: inv.status, memo: inv.memo,
      tax_invoice_no: ref.rows[0]?.tax_invoice_no ?? undefined,
      so_number: ref.rows[0]?.so_number ?? undefined,
      subtotal, tax, total: fmtSum(subtotal, tax),
      fob: inv.fob, fobTermName: inv.fob_term_name, deliveryTermName: inv.delivery_term_name,
      // F225: tarif PPN efektif baris (persen) untuk kolom tabel "taxRate".
      lines: inv.lines.map((l: Record<string, unknown>) => ({
        ...l,
        taxRate: tax && Number(inv.total) > 0 ? String((Number(tax) / Number(inv.total)) * 100) : "",
      })),
      otherCosts: (inv.otherCosts ?? []).map((oc: Record<string, unknown>) => ({
        description: String(oc.description ?? ""),
        amount: String(oc.amount ?? "0"),
      })),
      withholding: inv.withholding_amount ?? null,
    };
  }
  if (docType === "SALES_ORDER") {
    const so = await getSalesOrder(db, companyId, id);
    return {
      number: so.number, date: so.date, partner: so.customer_name, partnerLabel: "Kepada",
      status: so.status, memo: so.memo, lines: so.lines,
      subtotal: so.total, tax: null, total: so.total,
      fob: so.fob, fobTermName: so.fob_term_name, deliveryTermName: so.delivery_term_name,
    };
  }
  if (docType === "DELIVERY") {
    const d = await getDelivery(db, companyId, id);
    const so = await db.query<{ customer_name: string; fob: string; fob_term_name: string | null; delivery_term_name: string | null }>(
      `SELECT so.customer_name, so.fob, ft.name AS fob_term_name, dt.name AS delivery_term_name
         FROM sales_orders so
         LEFT JOIN delivery_terms dt ON dt.id = so.delivery_term_id
         LEFT JOIN fob_terms ft ON ft.id = so.fob_term_id
        WHERE so.id = $1 AND so.company_id = $2`,
      [d.so_id, companyId],
    );
    return {
      number: d.number, date: d.date, partner: so.rows[0]?.customer_name ?? "", partnerLabel: "Kepada",
      status: d.status, memo: d.memo, lines: d.lines,
      subtotal: d.total, tax: null, total: d.total,
      fob: so.rows[0]?.fob ?? "", fobTermName: so.rows[0]?.fob_term_name ?? null,
      deliveryTermName: so.rows[0]?.delivery_term_name ?? null,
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
  if (docType === "PPH21_BUPOT") {
    // F236: cetak Bukti Potong PPh 21 pegawai tetap (Formulir 1721-A1). id = "<employeeId>" atau
    // "<employeeId>:<year>".
    const sep = id.indexOf(":");
    const employeeId = sep >= 0 ? id.slice(0, sep) : id;
    const year = sep >= 0 ? id.slice(sep + 1) : undefined;
    const rep = await pph211721a1Detail(db, companyId, year || undefined, employeeId);
    const s = rep.summary;
    const e = rep.employee;
    const lines: Array<Record<string, unknown>> = [
      { description: "Penghasilan Bruto", qty: "1", unit_price: s.gross, amount: s.gross },
      { description: "Biaya Jabatan", qty: "1", unit_price: s.biaya_jabatan, amount: s.biaya_jabatan },
      { description: "Iuran Pensiun", qty: "1", unit_price: s.pension_contribution, amount: s.pension_contribution },
      { description: "Penghasilan Neto", qty: "1", unit_price: s.net_income, amount: s.net_income },
      { description: "PTKP", qty: "1", unit_price: s.ptkp, amount: s.ptkp },
      { description: "Penghasilan Kena Pajak", qty: "1", unit_price: s.pkp, amount: s.pkp },
      { description: "PPh 21 Terutang", qty: "1", unit_price: s.tax_annual, amount: s.tax_annual },
      { description: "PPh 21 Dipotong", qty: "1", unit_price: s.tax_withheld, amount: s.tax_withheld },
      { description: "Selisih PPh 21", qty: "1", unit_price: s.tax_difference, amount: s.tax_difference },
    ];
    return {
      number: `1721-A1/${rep.year}/${e.npwp || e.id_number || e.id.slice(0, 8)}`,
      date: `${rep.year}-12-31`, partner: e.name, partnerLabel: "Pegawai", status: "FINAL",
      memo: `Bukti Potong PPh 21 Pegawai Tetap Tahun Pajak ${rep.year} (Formulir 1721-A1)`,
      lines, subtotal: s.gross, tax: s.tax_annual, total: s.net,
      partner_npwp: e.npwp || e.id_number, partner_address: e.address || "",
      bupot: {
        year: rep.year, months: s.months, idNumber: e.id_number || "", position: e.position || "",
        address: e.address || "", ptkpStatus: e.ptkp_status || "",
        gross: s.gross, biayaJabatan: s.biaya_jabatan, pension: s.pension_contribution,
        bpjsHealth: s.bpjs_health, netIncome: s.net_income, ptkp: s.ptkp, pkp: s.pkp,
        taxWithheld: s.tax_withheld, taxAnnual: s.tax_annual, taxDifference: s.tax_difference, net: s.net,
      },
    };
  }
  if (docType === "PPH23_BUPOT") {
    // F237: cetak Bukti Potong PPh 23 dari pph23_withholdings (BPPU).
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      throw new LedgerError("id must be a valid UUID", 400);
    }
    const w = await getPph23Withholding(db, companyId, id);
    const npwpRow = await db.query<{ npwp: string }>(
      `SELECT COALESCE(c.npwp, '') AS npwp FROM pph23_withholdings w
         LEFT JOIN contacts c ON c.id = w.contact_id
        WHERE w.id = $1 AND w.company_id = $2`,
      [id, companyId],
    );
    const npwp = npwpRow.rows[0]?.npwp ?? "";
    const label = w.type === "RECEIVED" ? "Pemotong" : "Penerima Penghasilan";
    const lines: Array<Record<string, unknown>> = [
      { description: w.taxObject + (w.taxObjectCode ? ` (${w.taxObjectCode})` : ""), qty: "1", unit_price: w.baseAmount, amount: w.baseAmount },
    ];
    return {
      number: w.number, date: w.date ?? "", partner: w.counterpartName, partnerLabel: label,
      status: w.status, memo: `Bukti Potong PPh 23 — ${w.taxObject}`,
      lines, subtotal: w.baseAmount, tax: w.amount, total: w.amount,
      partner_npwp: npwp || undefined,
      bupot23: {
        type: w.type, taxObject: w.taxObject, taxObjectCode: w.taxObjectCode || "",
        baseAmount: w.baseAmount, rate: w.rate, amount: w.amount, npwp,
      },
    };
  }
  if (docType === "TAX_INVOICE") {
    const t = await getTaxInvoice(db, companyId, id);
    const dpp = t.dpp;
    const ppnbm = t.ppnbm;
    const lines: Array<Record<string, unknown>> = [
      { description: t.description || "Penyerahan Barang/Jasa Kena Pajak", qty: "1", unit_price: dpp, amount: dpp },
    ];
    if (Number(ppnbm) > 0) lines.push({ description: "PPnBM", qty: "1", unit_price: ppnbm, amount: ppnbm });
    return {
      number: t.tax_invoice_no, date: t.date, partner: t.partner_name, partnerLabel: t.direction === "IN" ? "Dari" : "Kepada",
      status: t.status, memo: t.description, lines,
      subtotal: dpp, tax: t.ppn, total: fmtSum(fmtSum(dpp, t.ppn), ppnbm),
      tax_invoice_no: t.tax_invoice_no, partner_npwp: t.partner_npwp, partner_address: t.partner_address ?? "", transaction_code: t.transaction_code,
      creditable: t.creditable, direction: t.direction, dpp, ppn: t.ppn, ppnbm,
    };
  }
  const inv = await getPurchaseInvoice(db, companyId, id);
  return {
    number: inv.number, date: inv.date, partner: inv.supplier_name, partnerLabel: "Dari",
    status: inv.status, memo: inv.memo, lines: inv.lines,
    subtotal: inv.total, tax: inv.tax_amount, total: fmtSum(inv.total, inv.tax_amount),
    fob: inv.fob, fobTermName: inv.fob_term_name,
  };
}

function fmtSum(a: string, b: string): string {
  const n = Number(a ?? 0) + Number(b ?? 0);
  return Number.isFinite(n) ? n.toFixed(4) : "0.0000";
}

function attrVarKey(name: unknown): string {
  return "attr_" + String(name ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

function attrVarsOf(doc: PrintDoc): Record<string, string> {
  const values = new Map<string, Set<string>>();
  for (const l of doc.lines ?? []) {
    const attrs = Array.isArray(l.attributes) ? (l.attributes as Array<Record<string, unknown>>) : [];
    for (const a of attrs) {
      const key = attrVarKey(a.name);
      const val = String(a.value ?? "").trim();
      if (key === "attr_" || !val) continue;
      if (!values.has(key)) values.set(key, new Set());
      values.get(key)!.add(val);
    }
  }
  const out: Record<string, string> = {};
  for (const [key, vals] of values) out[key] = [...vals].sort((a, b) => b.localeCompare(a)).join(", ");
  return out;
}

const LAYOUT_VAR_RE = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;

function layoutText(text: string, vars: Record<string, string>): string {
  return String(text ?? "").replace(LAYOUT_VAR_RE, (_m, key: string) => (key in vars ? vars[key] : ""));
}

function lineAttrsHtml(l: Record<string, unknown>): string {
  const attrs = Array.isArray(l.attributes) ? (l.attributes as Array<Record<string, unknown>>) : [];
  if (!attrs.length) return "";
  return `<div class="line-attr">${attrs.map((a) => `${esc(a.name)}: ${esc(a.value)}`).join(" · ")}</div>`;
}

function renderTableElement(e: PrintLayoutElement, doc: PrintDoc, decimalFormat: "ID" | "EN"): string {
  const labels: Record<string, string> = {
    no: "No", description: "Deskripsi", qty: "Qty", unitPrice: "Harga Satuan", amount: "Jumlah",
    taxCodeRef: "Kode Pajak", unit: "Satuan", attributes: "Atribut",
    taxRate: "Tarif Pajak (%)", discount: "Diskon",
  };
  const cells = (l: Record<string, unknown>, i: number) => {
    const attrs = Array.isArray(l.attributes) ? (l.attributes as Array<Record<string, unknown>>) : [];
    return e.columns.map((c) => {
      if (c === "no") return `<td class="c">${i + 1}</td>`;
      if (c === "description") return `<td>${esc(l.description)}${lineAttrsHtml(l)}</td>`;
      if (c === "qty") return `<td class="num">${qtyFmt(l.qty, decimalFormat)}</td>`;
      if (c === "unitPrice") return `<td class="num">${amount(l.unit_price, decimalFormat)}</td>`;
      if (c === "amount") return `<td class="num">${amount(l.amount, decimalFormat)}</td>`;
      if (c === "taxCodeRef") return `<td class="c">${esc(l.tax_code_ref ?? l.taxCodeRef ?? "")}</td>`;
      if (c === "unit") return `<td class="c">${esc(l.unit_name ?? l.unit ?? "")}</td>`;
      if (c === "attributes") return `<td>${attrs.map((a) => `${esc(a.name)}: ${esc(a.value)}`).join(" · ")}</td>`;
      if (c === "taxRate") return `<td class="num">${esc(l.taxRate ?? "")}</td>`;
      if (c === "discount") return `<td class="num">${amount(l.discount, decimalFormat)}</td>`;
      return `<td></td>`;
    }).join("");
  };
  const rows = (doc.lines ?? []).map((l, i) => `<tr>${cells(l, i)}</tr>`).join("");
  return `<table class="lines" style="font-size:${e.fontSize}px;${e.border ? "" : "border-collapse:collapse;border:none;"}">
    <thead><tr>${e.columns.map((c) => `<th class="${c === "no" ? "c" : c === "description" ? "" : "num"}">${labels[c]}</th>`).join("")}</tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
}

function renderBarcodeSvg(kind: "QR" | "BARCODE", text: string): string {
  if (!text.trim()) return "";
  try {
    const svg = kind === "QR"
      ? bwipToSVG({ bcid: "qrcode", text, scale: 2 })
      : bwipToSVG({ bcid: "code128", text, scale: 2, height: 10 });
    return svg;
  } catch {
    return "";
  }
}

// F225: elemen SECTION — blok bagian dokumen berjudul, berisi tabel baris
// dan/atau blok total; blok tidak berupa tabel membiarkan tabel bawaan
// digambar di posisi elemen (blok bertanda data-section-el).
function renderSectionElement(e: PrintLayoutElement, doc: PrintDoc, vars: Record<string, string>, decimalFormat: "ID" | "EN"): string {
  const parts = new Set(e.parts ?? [...PRINT_SECTION_PARTS]);
  const title = layoutText(e.text || "", vars);
  const head = `<div class="sec-title" style="font-size:${e.fontSize}px;font-weight:${e.bold ? 700 : 400};text-align:${e.align.toLowerCase()};${e.border ? "border-bottom:1px solid #333;padding:2px 0" : ""}">${esc(title)}</div>`;
  const blocks: string[] = [];
  if (parts.has("lines")) {
    blocks.push(`<!--SECTION_LINES-->`);
  }
  if (parts.has("otherCosts") && (doc.otherCosts?.length ?? 0) > 0) {
    const rows = doc.otherCosts!.map((oc) =>
      `<tr><td>${esc(oc.description)}</td><td class="num">${amount(oc.amount, decimalFormat)}</td></tr>`).join("");
    blocks.push(`<table class="lines sec-other"><thead><tr><th>Biaya Lainnya</th><th class="num">Jumlah</th></tr></thead><tbody>${rows}</tbody></table>`);
  }
  if (parts.has("subtotal") || parts.has("tax") || parts.has("withholding") || parts.has("total")) {
    const t: string[] = [];
    if (parts.has("subtotal")) t.push(`<tr><td>Subtotal</td><td class="num">${amount(doc.subtotal, decimalFormat)}</td></tr>`);
    if (parts.has("tax") && doc.tax !== null) t.push(`<tr><td>Pajak</td><td class="num">${amount(doc.tax, decimalFormat)}</td></tr>`);
    if (parts.has("withholding") && doc.withholding && Number(doc.withholding) !== 0) {
      t.push(`<tr><td>Potongan PPh</td><td class="num">${amount(doc.withholding, decimalFormat)}</td></tr>`);
    }
    if (parts.has("total")) t.push(`<tr><td><b>Total</b></td><td class="num"><b>${amount(doc.total, decimalFormat)}</b></td></tr>`);
    blocks.push(`<table class="totals">${t.join("")}</table>`);
  }
  return `<div class="section" data-el="SECTION">${head}${blocks.join("")}</div>`;
}

function renderLayoutElement(e: PrintLayoutElement, doc: PrintDoc, vars: Record<string, string>, decimalFormat: "ID" | "EN"): string {
  if (e.type === "SECTION") return renderSectionElement(e, doc, vars, decimalFormat);
  const style = [
    `width:${e.width}%`,
    `font-size:${e.fontSize}px`,
    `font-weight:${e.bold ? 700 : 400}`,
    `text-align:${e.align.toLowerCase()}`,
    e.border ? "border:1px solid #333;padding:4px 6px" : "",
    "margin:4px 0",
  ].filter(Boolean).join(";");
  const text = layoutText(e.text, vars);
  let inner = "";
  if (e.type === "TEXT") inner = `<div style="white-space:pre-wrap">${esc(text)}</div>`;
  else if (e.type === "IMAGE") inner = `<img src="${esc(text)}" alt="" style="width:${e.width}%;height:${e.height}px;object-fit:contain" />`;
  else if (e.type === "TABLE") return `<div class="el el-table" data-el="TABLE">${renderTableElement(e, doc, decimalFormat)}</div>`;
  else inner = `<div class="el-svg" style="height:${e.height}px">${renderBarcodeSvg(e.type, text)}</div>`;
  return `<div class="el" data-el="${e.type}" style="${style}">${inner}</div>`;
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
  viewer?: { userId: string; role: string },
  tplOverride?: PrintTemplateRow,
): Promise<RenderResult> {
  const docType = checkDocType(docTypeRaw);
  const tpl = tplOverride ?? await resolveTemplate(db, companyId, docType, templateId, viewer);
  const settings = await getSettings(db, companyId);
  const doc = await loadDoc(db, companyId, docType, docId);
  const title = DOC_TITLES[docType];

  const paperSize = tpl?.paper_size ?? "A4";
  const copyCount = tpl?.copy_count ?? 1;
  const showTax = tpl?.show_tax ?? true;
  const showSignature = tpl?.show_signature ?? true;
  const headerText = tpl?.header_text ?? "";
  const footerText = tpl?.footer_text || settings.invoiceFooter || "";
  const layout = tpl ? layoutOf(tpl) : [];
  const decimalFormat = checkDecimalFormat(settings.decimalFormat);
  const dateFormat = settings.dateFormat ?? "YYYY-MM-DD";
  const docDate = displayDate(doc.date, dateFormat);
  const completeness = await getTaxProfileCompleteness(db, companyId);
  const vars: Record<string, string> = {
    company_name: settings.companyName ?? "",
    company_address: settings.address ?? "",
    company_phone: settings.phone ?? "",
    company_email: settings.email ?? "",
    company_npwp: settings.npwp ?? "",
    tax_pkp_number: settings.pkpNumber ?? "",
    tax_pkp_registration_date: settings.pkpRegistrationDate ?? "",
    tax_klu: settings.kluCode ?? "",
    tax_nitku: settings.nitku ?? "",
    tax_address: settings.taxAddress ?? "",
    tax_address_source: settings.taxAddressSource ?? "INVOICE",
    tax_profile_complete: completeness.complete ? "LENGKAP" : "BELUM LENGKAP",
    tax_dpp_factor: settings.dppFactor ?? "1",
    include_tax_invoice_number: settings.includeTaxInvoiceNumber ? "true" : "false",
    include_purchase_order_number: settings.includePurchaseOrderNumber ? "true" : "false",
    doc_type: docType,
    title,
    doc_number: doc.number,
    doc_date: docDate,
    partner: doc.partner,
    status: doc.status,
    memo: doc.memo ?? "",
    subtotal: amount(doc.subtotal, decimalFormat),
    tax: doc.tax === null ? "" : amount(doc.tax, decimalFormat),
    total: amount(doc.total, decimalFormat),
    fob: doc.fobTermName ?? doc.fob ?? "",
    delivery_term: doc.deliveryTermName ?? "",
    tax_invoice_no: doc.tax_invoice_no ?? "",
    so_number: doc.so_number ?? "",
    partner_npwp: doc.partner_npwp ?? "",
    partner_address: doc.partner_address ?? "",
    transaction_code: doc.transaction_code ?? "",
    creditable: doc.creditable === undefined ? "" : doc.creditable ? "Ya" : "Tidak",
    direction: doc.direction ?? "",
    dpp: doc.dpp === undefined ? "" : amount(doc.dpp, decimalFormat),
    ppn: doc.ppn === undefined ? "" : amount(doc.ppn, decimalFormat),
    ppnbm: doc.ppnbm === undefined ? "" : amount(doc.ppnbm, decimalFormat),
    // F236: variabel Bukti Potong PPh 21 (1721-A1).
    bupot_year: doc.bupot?.year ?? "",
    employee_name: doc.bupot ? doc.partner : "",
    employee_npwp: doc.bupot ? doc.partner_npwp ?? "" : "",
    employee_nik: doc.bupot?.idNumber ?? "",
    employee_position: doc.bupot?.position ?? "",
    employee_address: doc.bupot?.address ?? "",
    ptkp_status: doc.bupot?.ptkpStatus ?? "",
    months_count: doc.bupot === undefined ? "" : String(doc.bupot.months),
    gross: doc.bupot ? amount(doc.bupot.gross, decimalFormat) : "",
    biaya_jabatan: doc.bupot ? amount(doc.bupot.biayaJabatan, decimalFormat) : "",
    pension_contribution: doc.bupot ? amount(doc.bupot.pension, decimalFormat) : "",
    bpjs_health: doc.bupot ? amount(doc.bupot.bpjsHealth, decimalFormat) : "",
    net_income: doc.bupot ? amount(doc.bupot.netIncome, decimalFormat) : "",
    ptkp: doc.bupot ? amount(doc.bupot.ptkp, decimalFormat) : "",
    pkp: doc.bupot ? amount(doc.bupot.pkp, decimalFormat) : "",
    tax_withheld: doc.bupot ? amount(doc.bupot.taxWithheld, decimalFormat) : "",
    tax_annual: doc.bupot ? amount(doc.bupot.taxAnnual, decimalFormat) : "",
    tax_difference: doc.bupot ? amount(doc.bupot.taxDifference, decimalFormat) : "",
    net: doc.bupot ? amount(doc.bupot.net, decimalFormat) : "",
    // F237: variabel Bukti Potong PPh 23.
    pph23_bupot_type: doc.bupot23?.type ?? "",
    pph23_tax_object: doc.bupot23?.taxObject ?? "",
    pph23_tax_object_code: doc.bupot23?.taxObjectCode ?? "",
    pph23_base: doc.bupot23 ? amount(doc.bupot23.baseAmount, decimalFormat) : "",
    pph23_rate: doc.bupot23 ? amount(doc.bupot23.rate, decimalFormat) : "",
    pph23_tax: doc.bupot23 ? amount(doc.bupot23.amount, decimalFormat) : "",
    counterpart_npwp: doc.bupot23?.npwp ?? "",
    ...attrVarsOf(doc),
  };
  const renderPlacement = (placement: PrintLayoutPlacement) =>
    layout.filter((e) => e.placement === placement).map((e) => renderLayoutElement(e, doc, vars, decimalFormat)).join("");
  // F225: SECTION boleh memesan tabel baris dan blok total; bila dicegat,
  // tabel bawaan tidak digambar agar tidak dobel.
  const sectionParts = (placement: PrintLayoutPlacement, part: PrintSectionPart) =>
    layout.some((e) => e.placement === placement && e.type === "SECTION" && (e.parts ?? [...PRINT_SECTION_PARTS]).includes(part));
  const linesBooked = sectionParts("BODY", "lines");
  const totalsBooked = (["subtotal", "tax", "withholding", "total"] as PrintSectionPart[]).some((p) => sectionParts("BODY", p));

  const companyLines = [settings.companyName, settings.address, settings.phone, settings.email, settings.npwp ? `NPWP: ${settings.npwp}` : ""]
    .map((s) => String(s ?? "").trim())
    .filter(Boolean);

  const metaRows: [string, string][] = [
    ["Nomor", doc.number],
    ["Tanggal", docDate],
    [doc.partnerLabel, doc.partner],
    ["Status", doc.status],
  ];
  if (doc.deliveryTermName) metaRows.push(["Syarat Pengiriman", doc.deliveryTermName]);
  if (doc.fobTermName) metaRows.push(["FOB", doc.fobTermName]);
  else if (doc.fob) metaRows.push(["FOB", doc.fob]);
  if (doc.partner_npwp) metaRows.push(["NPWP", doc.partner_npwp]);
  if (doc.partner_address) metaRows.push(["Alamat Pajak", doc.partner_address]);
  if (doc.transaction_code) metaRows.push(["Kode Transaksi", doc.transaction_code]);
  // F236: meta Bukti Potong PPh 21.
  if (doc.bupot) {
    metaRows.splice(1, 0, ["Tahun Pajak", doc.bupot.year]);
    if (doc.bupot.idNumber) metaRows.push(["NIK", doc.bupot.idNumber]);
    if (doc.bupot.position) metaRows.push(["Jabatan", doc.bupot.position]);
    if (doc.bupot.ptkpStatus) metaRows.push(["Status PTKP", doc.bupot.ptkpStatus]);
    metaRows.push(["Masa", `${doc.bupot.months} bulan`]);
  }
  // F237: meta Bukti Potong PPh 23.
  if (doc.bupot23) {
    metaRows.push(["Jenis Potongan", doc.bupot23.type === "RECEIVED" ? "Diterima (dipotong pelanggan)" : "Disetor (dipotong ke rekanan)"]);
    metaRows.push(["Objek Pajak", doc.bupot23.taxObject]);
    if (doc.bupot23.taxObjectCode) metaRows.push(["Kode Objek Pajak", doc.bupot23.taxObjectCode]);
    metaRows.push(["Tarif", `${Number(doc.bupot23.rate)}%`]);
  }
  // F228: referensi faktur pajak & PO pada cetakan faktur penjualan mengikuti preferensi profil pajak.
  if (docType === "SALES_INVOICE" && settings.includeTaxInvoiceNumber && doc.tax_invoice_no) {
    metaRows.push(["No. Faktur Pajak", doc.tax_invoice_no]);
  }
  if (docType === "SALES_INVOICE" && settings.includePurchaseOrderNumber && doc.so_number) {
    metaRows.push(["No. PO", doc.so_number]);
  }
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
        <td class="num">${qtyFmt(l.qty, decimalFormat)}</td>
        <td class="num">${amount(l.unit_price, decimalFormat)}</td>
        <td class="num">${amount(l.amount, decimalFormat)}</td>
      </tr>`;
    })
    .join("");

  const totals = [
    `<tr><td>Subtotal</td><td class="num">${amount(doc.subtotal, decimalFormat)}</td></tr>`,
  ];
  if (showTax && doc.tax !== null) totals.push(`<tr><td>Pajak</td><td class="num">${amount(doc.tax, decimalFormat)}</td></tr>`);
  totals.push(`<tr><td><b>Total</b></td><td class="num"><b>${amount(doc.total, decimalFormat)}</b></td></tr>`);

  const signature = showSignature
    ? `<table class="sign"><tr>
        <td>Dibuat oleh<br /><div class="space"></div>(_______________)</td>
        <td>Disetujui oleh<br /><div class="space"></div>(_______________)</td>
        <td>${esc(doc.partnerLabel === "Dari" ? "Pemasok" : docType === "PPH21_BUPOT" ? "Pegawai" : docType === "PPH23_BUPOT" ? (doc.bupot23?.type === "RECEIVED" ? "Pemotong" : "Penerima Penghasilan") : "Pelanggan")}<br /><div class="space"></div>${esc(doc.partner)}</td>
      </tr></table>`
    : "";

  const linesTable = `<table class="lines">
    <thead><tr><th class="c">No</th><th>Deskripsi</th><th class="num">Qty</th><th class="num">Harga Satuan</th><th class="num">Jumlah</th></tr></thead>
    <tbody>${lineRows}</tbody>
  </table>`;
  const totalsTable = `<table class="totals">${totals.join("")}</table>`;
  const bodyHtml = renderPlacement("BODY").replaceAll("<!--SECTION_LINES-->", linesTable);
  const sheet = `
<div class="sheet">
  ${copyCount > 1 ? `<div class="copy">Lembar 1 / ${copyCount}</div>` : ""}
  <div class="header">
    <div>
      <h1>${esc(title)}</h1>
      <div class="company">
        ${companyLines.map((l) => `<div>${esc(l)}</div>`).join("")}
        ${headerText ? `<div class="note">${esc(headerText)}</div>` : ""}
        ${renderPlacement("HEADER")}
      </div>
    </div>
  </div>
  <table class="meta">
    ${metaRows.map(([k, v]) => `<tr><td class="k">${esc(k)}</td><td>: ${esc(v)}</td></tr>`).join("")}
  </table>
  ${bodyHtml}
  ${linesBooked ? "" : linesTable}
  ${totalsBooked ? "" : totalsTable}
  ${signature}
  ${renderPlacement("FOOTER")}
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
@page { size: ${PAPER_CSS[paperSize] ?? paperSize}; margin: 10mm; }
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
.el { box-sizing: border-box; overflow: hidden; }
.el-svg svg { height: 100%; width: 100%; }
.el-image img { display: inline-block; }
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
