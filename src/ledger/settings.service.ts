import type { Queryable } from "../db.js";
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
  updated_at: string | Date;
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
}

async function ensureRow(db: Queryable, companyId: string): Promise<SettingsRow> {
  await db.query(
    `INSERT INTO company_settings (company_id) VALUES ($1) ON CONFLICT (company_id) DO NOTHING`,
    [companyId],
  );
  const r = await db.query<SettingsRow>(
    `SELECT company_id, address, phone, email, npwp, fiscal_year_start_month, tax_enabled,
            tax_rate, invoice_footer, updated_at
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
  };
}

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

  await db.query(
    `UPDATE company_settings
        SET address = $1, phone = $2, email = $3, npwp = $4,
            fiscal_year_start_month = $5, tax_enabled = $6, tax_rate = $7,
            invoice_footer = $8, updated_at = now()
      WHERE company_id = $9`,
    [address, phone, email, npwp, fiscalYearStartMonth, taxEnabled, fmt(taxRate), invoiceFooter, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "company_settings",
    entityId: ctx.companyId,
    detail: { fiscalYearStartMonth, taxEnabled, taxRate: fmt(taxRate) },
  });
  return getSettings(db, ctx.companyId);
}
