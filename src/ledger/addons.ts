import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { LedgerError } from "../ledger.js";

export const ADDON_CATALOG: { code: string; name: string }[] = [
  { code: "contractor", name: "Proyek Kontraktor" },
  { code: "smartlink-ecommerce", name: "SmartLink E-Commerce" },
  { code: "smartlink-ebanking", name: "SmartLink e-Banking" },
  { code: "smartlink-va", name: "SmartLink Virtual Account" },
  { code: "smartlink-epayment", name: "SmartLink e-Payment" },
  { code: "smartlink-tax", name: "SmartLink Tax / e-Faktur" },
  { code: "psak118", name: "PSAK 118" },
  { code: "two-factor", name: "Autentikasi 2 Faktor" },
];

export async function isAddonEnabled(db: Queryable, companyId: string, code: string): Promise<boolean> {
  const r = await db.query<{ enabled: boolean }>(
    `SELECT enabled FROM addons WHERE company_id = $1 AND code = $2`,
    [companyId, code],
  );
  return r.rows.length > 0 && Boolean(r.rows[0].enabled);
}

export async function requireAddon(db: Queryable, companyId: string, code: string): Promise<void> {
  if (await isAddonEnabled(db, companyId, code)) return;
  const entry = ADDON_CATALOG.find((c) => c.code === code);
  throw new LedgerError(`Add-on ${entry?.name ?? code} belum aktif`, 403);
}

export async function seedDefaultAddons(db: Queryable, companyId: string): Promise<void> {
  for (const c of ADDON_CATALOG) {
    await db.query(
      `INSERT INTO addons (id, company_id, code, name, enabled)
       VALUES ($1,$2,$3,$4,true)
       ON CONFLICT (company_id, code) DO NOTHING`,
      [randomUUID(), companyId, c.code, c.name],
    );
  }
}
