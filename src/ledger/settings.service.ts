import type { Queryable } from "../db.js";
import { randomUUID } from "node:crypto";
import { audit, dec, fmt, LedgerError } from "../ledger.js";

interface SettingsRow {
  company_id: string;
  address: string;
  phone: string;
  email: string;
  npwp: string;
  fiscal_year_start_month: number;
  tax_enabled: boolean;
  tax_rate: string;
  invoice_footer: string;
  date_format: string;
  default_unit: string;
  default_brand: string;
  default_payment_term_days: number;
  negative_stock_allowed: boolean;
  quantity_decimals: number;
  default_sales_account: string;
  default_purchase_account: string;
  sales_invoice_memo: string;
  purchase_invoice_memo: string;
  smtp_host: string;
  smtp_port: number;
  smtp_secure: boolean;
  smtp_user: string;
  smtp_pass: string;
  smtp_from: string;
  default_warehouse_id: string | null;
  default_asset_life_months: number;
  default_asset_method: string;
  default_pph21_rate: string;
  default_pph26_rate: string;
  is_pkp: boolean;
  pkp_registration_date: string | Date | null;
  pkp_number: string;
  klu_code: string;
  nitku: string;
  tax_address: string;
  tax_address_source: string;
  include_tax_invoice_number: boolean;
  include_purchase_order_number: boolean;
  dpp_factor: string;
  default_receivable_aging_days: number;
  default_inventory_aging_days: number;
  commission_base: string;
  decimal_format: string;
  aging_base: string;
  access_hours_enabled: boolean;
  access_hours_start: string;
  access_hours_end: string;
  tax_email_subject: string;
  tax_email_body: string;
  updated_at: string | Date;
}

export async function getTaxProfileCompleteness(db: Queryable, companyId: string) {
  const s = await getSettings(db, companyId);
  const required = ["npwp"];
  if (s.isPkp) required.push("pkpRegistrationDate", "pkpNumber", "kluCode", "nitku", "taxAddress");
  const missing = required.filter((key) => !String((s as Record<string, unknown>)[key] ?? "").trim());
  return { complete: missing.length === 0, missing, required };
}

export interface SettingsInput {
  address?: string;
  phone?: string;
  email?: string;
  npwp?: string;
  fiscalYearStartMonth?: number | string;
  taxEnabled?: boolean;
  taxRate?: string | number;
  invoiceFooter?: string;
  dateFormat?: string;
  defaultUnit?: string;
  defaultBrand?: string;
  defaultPaymentTermDays?: number | string;
  negativeStockAllowed?: boolean;
  quantityDecimals?: number | string;
  defaultSalesAccount?: string;
  defaultPurchaseAccount?: string;
  salesInvoiceMemo?: string;
  purchaseInvoiceMemo?: string;
  smtpHost?: string;
  smtpPort?: number | string;
  smtpSecure?: boolean;
  smtpUser?: string;
  smtpPass?: string;
  smtpFrom?: string;
  defaultWarehouseId?: string;
  defaultAssetLifeMonths?: number | string;
  defaultAssetMethod?: string;
  defaultPph21Rate?: string | number;
  defaultPph26Rate?: string | number;
  isPkp?: boolean;
  pkpRegistrationDate?: string | null;
  pkpNumber?: string;
  kluCode?: string;
  nitku?: string;
  taxAddress?: string;
  taxAddressSource?: string;
  includeTaxInvoiceNumber?: boolean;
  includePurchaseOrderNumber?: boolean;
  dppFactor?: string;
  defaultReceivableAgingDays?: number | string;
  defaultInventoryAgingDays?: number | string;
  commissionBase?: string;
  decimalFormat?: string;
  agingBase?: string;
  accessHoursEnabled?: boolean;
  accessHoursStart?: string;
  accessHoursEnd?: string;
  taxEmailSubject?: string;
  taxEmailBody?: string;
}

async function ensureRow(db: Queryable, companyId: string): Promise<SettingsRow> {
  await db.query(
    `INSERT INTO company_settings (company_id) VALUES ($1) ON CONFLICT (company_id) DO NOTHING`,
    [companyId],
  );
  const r = await db.query<SettingsRow>(
    `SELECT company_id, address, phone, email, npwp, fiscal_year_start_month, tax_enabled,
            tax_rate, invoice_footer, date_format, default_unit, default_brand,
            default_payment_term_days, negative_stock_allowed, quantity_decimals,
            default_sales_account, default_purchase_account, sales_invoice_memo, purchase_invoice_memo,
            smtp_host, smtp_port, smtp_secure, smtp_user, smtp_pass, smtp_from,
            default_warehouse_id, default_asset_life_months, default_asset_method,
            default_pph21_rate, default_pph26_rate,
            is_pkp, pkp_registration_date, pkp_number, klu_code,            nitku, tax_address, tax_address_source, include_tax_invoice_number, include_purchase_order_number, dpp_factor,
            default_receivable_aging_days, default_inventory_aging_days, commission_base,
            decimal_format, aging_base,
            access_hours_enabled, access_hours_start, access_hours_end,
            tax_email_subject, tax_email_body,
            updated_at
       FROM company_settings WHERE company_id = $1`,
    [companyId],
  );
  return r.rows[0];
}

async function toJson(db: Queryable, companyId: string, row: SettingsRow) {
  const c = await db.query<{ name: string }>(`SELECT name FROM companies WHERE id = $1`, [companyId]);
  return {
    companyName: c.rows[0]?.name ?? "",
    address: row.address,
    phone: row.phone,
    email: row.email,
    npwp: row.npwp,
    fiscalYearStartMonth: Number(row.fiscal_year_start_month),
    taxEnabled: Boolean(row.tax_enabled),
    taxRate: fmt(dec(String(row.tax_rate))),
    invoiceFooter: row.invoice_footer,
    dateFormat: row.date_format ?? "YYYY-MM-DD",
    defaultUnit: row.default_unit ?? "PCS",
    defaultBrand: row.default_brand ?? "",
    defaultPaymentTermDays: Number(row.default_payment_term_days ?? 30),
    negativeStockAllowed: Boolean(row.negative_stock_allowed),
    quantityDecimals: Number(row.quantity_decimals ?? 4),
    defaultSalesAccount: row.default_sales_account || "4100",
    defaultPurchaseAccount: row.default_purchase_account || "1300",
    salesInvoiceMemo: row.sales_invoice_memo ?? "",
    purchaseInvoiceMemo: row.purchase_invoice_memo ?? "",
    smtpHost: row.smtp_host ?? "",
    smtpPort: Number(row.smtp_port ?? 587),
    smtpSecure: Boolean(row.smtp_secure),
    smtpUser: row.smtp_user ?? "",
    smtpPasswordSet: Boolean(row.smtp_pass),
    smtpFrom: row.smtp_from ?? "",
    defaultWarehouseId: row.default_warehouse_id ?? "",
    defaultAssetLifeMonths: Number(row.default_asset_life_months ?? 60),
    defaultAssetMethod: row.default_asset_method ?? "SL",
    defaultPph21Rate: fmt(dec(String(row.default_pph21_rate ?? "5"))),
    defaultPph26Rate: fmt(dec(String(row.default_pph26_rate ?? "20"))),
    isPkp: Boolean(row.is_pkp),
    pkpRegistrationDate: dateStr(row.pkp_registration_date),
    pkpNumber: row.pkp_number ?? "",
    kluCode: row.klu_code ?? "",
    nitku: row.nitku ?? "",
    taxAddress: row.tax_address ?? "",
    taxAddressSource: row.tax_address_source === "CUSTOMER" ? "CUSTOMER" : "INVOICE",
    includeTaxInvoiceNumber: Boolean(row.include_tax_invoice_number),
    includePurchaseOrderNumber: Boolean(row.include_purchase_order_number),
    dppFactor: row.dpp_factor === "11/12" ? "11/12" : "1",
    defaultReceivableAgingDays: Number(row.default_receivable_aging_days ?? 30),
    defaultInventoryAgingDays: Number(row.default_inventory_aging_days ?? 30),
    commissionBase: row.commission_base ?? "INVOICE",
    decimalFormat: row.decimal_format ?? "ID",
    agingBase: row.aging_base ?? "DUE_DATE",
    accessHoursEnabled: Boolean(row.access_hours_enabled),
    accessHoursStart: row.access_hours_start ?? "08:00",
    accessHoursEnd: row.access_hours_end ?? "17:00",
    taxEmailSubject: row.tax_email_subject ?? "",
    taxEmailBody: row.tax_email_body ?? "",
  };
}

const dateStr = (v: unknown) =>
  v ? (v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10)) : "";

export async function getSettings(db: Queryable, companyId: string) {
  const row = await ensureRow(db, companyId);
  return toJson(db, companyId, row);
}

export async function updateSettings(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: SettingsInput,
) {
  const cur = await ensureRow(db, ctx.companyId);
  const b = body ?? {};

  let fiscalYearStartMonth = Number(cur.fiscal_year_start_month);
  if (b.fiscalYearStartMonth !== undefined) {
    const n = Number(b.fiscalYearStartMonth);
    if (!Number.isInteger(n) || n < 1 || n > 12) {
      throw new LedgerError("Invalid fiscal year start month", 400);
    }
    fiscalYearStartMonth = n;
  }

  let taxRate = dec(String(cur.tax_rate));
  if (b.taxRate !== undefined) {
    let n: bigint;
    try {
      n = dec(b.taxRate as string | number);
    } catch {
      throw new LedgerError("Invalid tax rate", 400);
    }
    if (n < 0n || n > dec("100")) throw new LedgerError("Invalid tax rate", 400);
    taxRate = n;
  }

  const email = b.email === undefined ? cur.email : String(b.email ?? "");
  if (email && !email.includes("@")) throw new LedgerError("Invalid email", 400);

  const address = b.address === undefined ? cur.address : String(b.address ?? "");
  const phone = b.phone === undefined ? cur.phone : String(b.phone ?? "");
  const npwp = b.npwp === undefined ? cur.npwp : String(b.npwp ?? "");
  const taxEnabled = b.taxEnabled === undefined ? Boolean(cur.tax_enabled) : Boolean(b.taxEnabled);
  const invoiceFooter = b.invoiceFooter === undefined ? cur.invoice_footer : String(b.invoiceFooter ?? "");
  const dateFormat = b.dateFormat === undefined ? cur.date_format : String(b.dateFormat ?? "YYYY-MM-DD");
  if (dateFormat !== "YYYY-MM-DD" && dateFormat !== "DD/MM/YYYY") {
    throw new LedgerError("Invalid date format", 400);
  }

  const defaultUnit = b.defaultUnit === undefined ? cur.default_unit : String(b.defaultUnit ?? "").trim();
  if (!defaultUnit) throw new LedgerError("defaultUnit required", 400);
  const defaultBrand = b.defaultBrand === undefined ? cur.default_brand : String(b.defaultBrand ?? "").trim();

  let defaultPaymentTermDays = Number(cur.default_payment_term_days ?? 30);
  if (b.defaultPaymentTermDays !== undefined && b.defaultPaymentTermDays !== null && (b.defaultPaymentTermDays as unknown) !== "") {
    const n = Number(b.defaultPaymentTermDays);
    if (!Number.isInteger(n) || n < 0 || n > 3650) throw new LedgerError("Invalid default payment term days", 400);
    defaultPaymentTermDays = n;
  }

  let quantityDecimals = Number(cur.quantity_decimals ?? 4);
  if (b.quantityDecimals !== undefined && b.quantityDecimals !== null && (b.quantityDecimals as unknown) !== "") {
    const n = Number(b.quantityDecimals);
    if (!Number.isInteger(n) || n < 0 || n > 6) throw new LedgerError("Invalid quantity decimals", 400);
    quantityDecimals = n;
  }
  const negativeStockAllowed =
    b.negativeStockAllowed === undefined ? Boolean(cur.negative_stock_allowed) : Boolean(b.negativeStockAllowed);

  const defaultSalesAccount =
    b.defaultSalesAccount === undefined ? cur.default_sales_account : String(b.defaultSalesAccount ?? "").trim();
  if (!defaultSalesAccount) throw new LedgerError("defaultSalesAccount required", 400);
  const defaultPurchaseAccount =
    b.defaultPurchaseAccount === undefined ? cur.default_purchase_account : String(b.defaultPurchaseAccount ?? "").trim();
  if (!defaultPurchaseAccount) throw new LedgerError("defaultPurchaseAccount required", 400);
  for (const code of [defaultSalesAccount, defaultPurchaseAccount]) {
    if (code === cur.default_sales_account || code === cur.default_purchase_account) continue;
    const acc = await db.query(`SELECT 1 FROM accounts WHERE company_id = $1 AND code = $2`, [ctx.companyId, code]);
    if (!acc.rows.length) throw new LedgerError(`Account code not found: ${code}`, 400);
  }
  const salesInvoiceMemo =
    b.salesInvoiceMemo === undefined ? cur.sales_invoice_memo : String(b.salesInvoiceMemo ?? "");
  const purchaseInvoiceMemo =
    b.purchaseInvoiceMemo === undefined ? cur.purchase_invoice_memo : String(b.purchaseInvoiceMemo ?? "");

  const smtpHost = b.smtpHost === undefined ? cur.smtp_host : String(b.smtpHost ?? "").trim();
  if (/\s/.test(smtpHost)) throw new LedgerError("Invalid SMTP host", 400);
  let smtpPort = Number(cur.smtp_port ?? 587);
  if (b.smtpPort !== undefined && b.smtpPort !== null && (b.smtpPort as unknown) !== "") {
    const n = Number(b.smtpPort);
    if (!Number.isInteger(n) || n < 1 || n > 65535) throw new LedgerError("Invalid SMTP port", 400);
    smtpPort = n;
  }
  const smtpSecure = b.smtpSecure === undefined ? Boolean(cur.smtp_secure) : Boolean(b.smtpSecure);
  const smtpUser = b.smtpUser === undefined ? cur.smtp_user : String(b.smtpUser ?? "").trim();
  const smtpPass = b.smtpPass === undefined ? cur.smtp_pass : String(b.smtpPass ?? "");
  const smtpFrom = b.smtpFrom === undefined ? cur.smtp_from : String(b.smtpFrom ?? "").trim();
  if (smtpFrom && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(smtpFrom)) {
    throw new LedgerError("Invalid SMTP from address", 400);
  }

  let defaultWarehouseId = cur.default_warehouse_id ?? "";
  if (b.defaultWarehouseId !== undefined) {
    const w = String(b.defaultWarehouseId ?? "").trim();
    if (w) {
      const wh = await db.query(`SELECT 1 FROM warehouses WHERE id = $1 AND company_id = $2`, [w, ctx.companyId]);
      if (!wh.rows.length) throw new LedgerError("Warehouse not found", 400);
    }
    defaultWarehouseId = w;
  }
  let defaultAssetLifeMonths = Number(cur.default_asset_life_months ?? 60);
  if (b.defaultAssetLifeMonths !== undefined && b.defaultAssetLifeMonths !== null && (b.defaultAssetLifeMonths as unknown) !== "") {
    const n = Number(b.defaultAssetLifeMonths);
    if (!Number.isInteger(n) || n < 1 || n > 1200) throw new LedgerError("Invalid default asset life months", 400);
    defaultAssetLifeMonths = n;
  }
  const defaultAssetMethod =
    b.defaultAssetMethod === undefined ? cur.default_asset_method : String(b.defaultAssetMethod ?? "").trim();
  if (defaultAssetMethod !== "SL" && defaultAssetMethod !== "DDB") {
    throw new LedgerError("Invalid default asset method", 400);
  }
  let defaultPph21Rate = dec(String(cur.default_pph21_rate ?? "5"));
  if (b.defaultPph21Rate !== undefined && b.defaultPph21Rate !== null && (b.defaultPph21Rate as unknown) !== "") {
    let n: bigint;
    try { n = dec(b.defaultPph21Rate as string | number); } catch { throw new LedgerError("Invalid default PPh 21 rate", 400); }
    if (n <= 0n || n > dec("100")) throw new LedgerError("Invalid default PPh 21 rate", 400);
    defaultPph21Rate = n;
  }
  let defaultPph26Rate = dec(String(cur.default_pph26_rate ?? "20"));
  if (b.defaultPph26Rate !== undefined && b.defaultPph26Rate !== null && (b.defaultPph26Rate as unknown) !== "") {
    let n: bigint;
    try { n = dec(b.defaultPph26Rate as string | number); } catch { throw new LedgerError("Invalid default PPh 26 rate", 400); }
    if (n <= 0n || n > dec("100")) throw new LedgerError("Invalid default PPh 26 rate", 400);
    defaultPph26Rate = n;
  }

  const isPkp = b.isPkp === undefined ? Boolean(cur.is_pkp) : Boolean(b.isPkp);
  let pkpRegistrationDate: string =
    dateStr(cur.pkp_registration_date);
  if (b.pkpRegistrationDate !== undefined) {
    const v = b.pkpRegistrationDate === null ? "" : String(b.pkpRegistrationDate).trim();
    if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new LedgerError("Invalid PKP registration date", 400);
    pkpRegistrationDate = v;
  }
  const pkpNumber = b.pkpNumber === undefined ? cur.pkp_number : String(b.pkpNumber ?? "").trim();
  const kluCode = b.kluCode === undefined ? cur.klu_code : String(b.kluCode ?? "").trim();
  const nitku = b.nitku === undefined ? cur.nitku : String(b.nitku ?? "").trim();
  const taxAddress = b.taxAddress === undefined ? cur.tax_address : String(b.taxAddress ?? "").trim();
  const taxAddressSource = b.taxAddressSource === undefined ? (cur.tax_address_source ?? "INVOICE") : String(b.taxAddressSource ?? "").trim();
  if (taxAddressSource !== "CUSTOMER" && taxAddressSource !== "INVOICE") {
    throw new LedgerError("Invalid taxAddressSource", 400);
  }
  const includeTaxInvoiceNumber = b.includeTaxInvoiceNumber === undefined
    ? Boolean(cur.include_tax_invoice_number) : Boolean(b.includeTaxInvoiceNumber);
  const includePurchaseOrderNumber = b.includePurchaseOrderNumber === undefined
    ? Boolean(cur.include_purchase_order_number) : Boolean(b.includePurchaseOrderNumber);
  const dppFactor = b.dppFactor === undefined ? cur.dpp_factor : String(b.dppFactor ?? "").trim();
  if (dppFactor !== "1" && dppFactor !== "11/12") {
    throw new LedgerError("Invalid dppFactor", 400);
  }
  const intSetting = (val: number | string | undefined, curVal: number, label: string): number => {
    if (val === undefined || val === null || (val as unknown) === "") return Number(curVal ?? 30);
    const n = Number(val);
    if (!Number.isInteger(n) || n < 1 || n > 3650) throw new LedgerError(`Invalid ${label}`, 400);
    return n;
  };
  const defaultReceivableAgingDays = intSetting(
    b.defaultReceivableAgingDays, Number(cur.default_receivable_aging_days ?? 30), "default receivable aging days",
  );
  const defaultInventoryAgingDays = intSetting(
    b.defaultInventoryAgingDays, Number(cur.default_inventory_aging_days ?? 30), "default inventory aging days",
  );
  const commissionBase = b.commissionBase === undefined ? cur.commission_base : String(b.commissionBase ?? "").trim();
  if (commissionBase !== "INVOICE" && commissionBase !== "PAID") throw new LedgerError("Invalid commissionBase", 400);
  const decimalFormat = b.decimalFormat === undefined ? cur.decimal_format : String(b.decimalFormat ?? "").trim();
  if (decimalFormat !== "ID" && decimalFormat !== "EN") throw new LedgerError("Invalid decimalFormat", 400);
  const agingBase = b.agingBase === undefined ? cur.aging_base : String(b.agingBase ?? "").trim();
  if (agingBase !== "INVOICE_DATE" && agingBase !== "DUE_DATE") throw new LedgerError("Invalid agingBase", 400);
  const accessHoursEnabled =
    b.accessHoursEnabled === undefined ? Boolean(cur.access_hours_enabled) : Boolean(b.accessHoursEnabled);
  const isTime = (v: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
  const accessHoursStart =
    b.accessHoursStart === undefined ? cur.access_hours_start ?? "08:00" : String(b.accessHoursStart ?? "").trim();
  const accessHoursEnd =
    b.accessHoursEnd === undefined ? cur.access_hours_end ?? "17:00" : String(b.accessHoursEnd ?? "").trim();
  if (!isTime(accessHoursStart)) throw new LedgerError("Invalid accessHoursStart", 400);
  if (!isTime(accessHoursEnd)) throw new LedgerError("Invalid accessHoursEnd", 400);
  const taxEmailSubject =
    b.taxEmailSubject === undefined ? (cur.tax_email_subject ?? "") : String(b.taxEmailSubject ?? "").trim();
  if (taxEmailSubject.length > 500) throw new LedgerError("taxEmailSubject too long", 400);
  const taxEmailBody =
    b.taxEmailBody === undefined ? (cur.tax_email_body ?? "") : String(b.taxEmailBody ?? "");
  if (taxEmailBody.length > 20000) throw new LedgerError("taxEmailBody too long", 400);

  await db.query(
    `UPDATE company_settings
        SET address = $1, phone = $2, email = $3, npwp = $4,
            fiscal_year_start_month = $5, tax_enabled = $6, tax_rate = $7,
            invoice_footer = $8, date_format = $9, updated_at = now(),
            default_unit = $10, default_brand = $11, default_payment_term_days = $12,
            negative_stock_allowed = $13, quantity_decimals = $14,
            default_sales_account = $15, default_purchase_account = $16,
            sales_invoice_memo = $17, purchase_invoice_memo = $18,
            smtp_host = $19, smtp_port = $20, smtp_secure = $21,
            smtp_user = $22, smtp_pass = $23, smtp_from = $24,
            default_warehouse_id = $26, default_asset_life_months = $27,
            default_asset_method = $28, default_pph21_rate = $29, default_pph26_rate = $30,
            is_pkp = $31, pkp_registration_date = $32, pkp_number = $33, klu_code = $34,
            nitku = $35, tax_address = $36, tax_address_source = $37,
            include_tax_invoice_number = $38, include_purchase_order_number = $39, dpp_factor = $40,
            default_receivable_aging_days = $41, default_inventory_aging_days = $42,
            commission_base = $43, decimal_format = $44, aging_base = $45,
            access_hours_enabled = $46, access_hours_start = $47, access_hours_end = $48,
            tax_email_subject = $49, tax_email_body = $50
      WHERE company_id = $25`,
    [address, phone, email, npwp, fiscalYearStartMonth, taxEnabled, fmt(taxRate), invoiceFooter, dateFormat,
     defaultUnit, defaultBrand, defaultPaymentTermDays, negativeStockAllowed, quantityDecimals,
     defaultSalesAccount, defaultPurchaseAccount, salesInvoiceMemo, purchaseInvoiceMemo,
     smtpHost, smtpPort, smtpSecure, smtpUser, smtpPass, smtpFrom, ctx.companyId,
     defaultWarehouseId || null, defaultAssetLifeMonths, defaultAssetMethod,
     fmt(defaultPph21Rate), fmt(defaultPph26Rate),
     isPkp, pkpRegistrationDate || null, pkpNumber, kluCode, nitku, taxAddress, taxAddressSource,
     includeTaxInvoiceNumber, includePurchaseOrderNumber, dppFactor,
     defaultReceivableAgingDays, defaultInventoryAgingDays, commissionBase, decimalFormat, agingBase,
     accessHoursEnabled, accessHoursStart, accessHoursEnd, taxEmailSubject, taxEmailBody],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "company_settings",
    entityId: ctx.companyId,
    detail: { fiscalYearStartMonth, taxEnabled, taxRate: fmt(taxRate), dateFormat, defaultUnit, defaultBrand, defaultPaymentTermDays, negativeStockAllowed, quantityDecimals, defaultSalesAccount, defaultPurchaseAccount, salesInvoiceMemo, purchaseInvoiceMemo, smtpHost, smtpPort, smtpSecure, smtpUser, smtpFrom },
  });
  return getSettings(db, ctx.companyId);
}

// --------------------------------------------------------- Payment terms

interface PaymentTermRow {
  id: string;
  company_id: string;
  name: string;
  days: number;
  is_active: boolean;
  created_at: string | Date;
}

function paymentTermJson(r: PaymentTermRow) {
  return {
    id: r.id,
    name: r.name,
    days: Number(r.days),
    isActive: Boolean(r.is_active),
    createdAt: r.created_at,
  };
}

export async function listPaymentTerms(db: Queryable, companyId: string) {
  const r = await db.query<PaymentTermRow>(
    `SELECT id, company_id, name, days, is_active, created_at
       FROM payment_terms WHERE company_id = $1 ORDER BY days, name`,
    [companyId],
  );
  return { data: r.rows.map(paymentTermJson) };
}

export async function createPaymentTerm(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { name?: string; days?: number | string; installments?: { installmentNo?: number; percent?: number | string; days?: number | string }[] },
) {
  const name = String(body?.name ?? "").trim();
  if (!name) throw new LedgerError("name required", 400);
  const days = Number(body?.days);
  if (!Number.isInteger(days) || days < 0) throw new LedgerError("days must be a non-negative integer", 400);
  const dup = await db.query(`SELECT 1 FROM payment_terms WHERE company_id = $1 AND name = $2`, [ctx.companyId, name]);
  if (dup.rows.length) throw new LedgerError("Payment term name already exists", 400);
  const id = randomUUID();
  await db.query(
    `INSERT INTO payment_terms (id, company_id, name, days) VALUES ($1,$2,$3,$4)`,
    [id, ctx.companyId, name, days],
  );
  const installments = Array.isArray(body?.installments) ? body.installments : [];
  let totalPercent = 0;
  for (let i = 0; i < installments.length; i += 1) {
    const x = installments[i] ?? {};
    const no = Number(x.installmentNo ?? i + 1);
    const percent = Number(x.percent);
    const offset = Number(x.days);
    if (!Number.isInteger(no) || no < 1 || !Number.isFinite(percent) || percent <= 0 || percent > 100 || !Number.isInteger(offset) || offset < 0) {
      throw new LedgerError("Invalid payment term installment", 400);
    }
    totalPercent += percent;
    await db.query(`INSERT INTO payment_term_installments (id, payment_term_id, installment_no, percent, days) VALUES ($1,$2,$3,$4,$5)`, [randomUUID(), id, no, percent, offset]);
  }
  if (installments.length && Math.abs(totalPercent - 100) > 0.0001) throw new LedgerError("Payment term installment percentages must total 100", 400);
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "CREATE", entity: "payment_term", entityId: id,
    detail: { name, days },
  });
  const r = await db.query<PaymentTermRow>(
    `SELECT id, company_id, name, days, is_active, created_at FROM payment_terms WHERE id = $1`,
    [id],
  );
  return paymentTermJson(r.rows[0]);
}

export async function updatePaymentTerm(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { name?: string; days?: number | string; isActive?: boolean },
) {
  const cur = await db.query<PaymentTermRow>(
    `SELECT id, company_id, name, days, is_active, created_at FROM payment_terms WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const row = cur.rows[0];
  if (!row) throw new LedgerError("Payment term not found", 404);
  const b = body ?? {};
  let name = row.name;
  if (b.name !== undefined) {
    name = String(b.name ?? "").trim();
    if (!name) throw new LedgerError("name required", 400);
    const dup = await db.query(
      `SELECT 1 FROM payment_terms WHERE company_id = $1 AND name = $2 AND id <> $3`,
      [ctx.companyId, name, id],
    );
    if (dup.rows.length) throw new LedgerError("Payment term name already exists", 400);
  }
  let days = Number(row.days);
  if (b.days !== undefined) {
    days = Number(b.days);
    if (!Number.isInteger(days) || days < 0) throw new LedgerError("days must be a non-negative integer", 400);
  }
  const isActive = b.isActive === undefined ? Boolean(row.is_active) : Boolean(b.isActive);
  await db.query(
    `UPDATE payment_terms SET name = $1, days = $2, is_active = $3 WHERE id = $4 AND company_id = $5`,
    [name, days, isActive, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId, userId: ctx.userId, action: "UPDATE", entity: "payment_term", entityId: id,
    detail: { name, days, isActive },
  });
  return paymentTermJson({ ...row, name, days, is_active: isActive });
}
