import type { Queryable } from "../db.js";
import { LedgerError } from "../ledger.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// F220: dimensi cabang untuk faktur pajak & bukti potong (filter laporan pajak).
export async function resolveTaxBranchId(db: Queryable, companyId: string, raw: unknown): Promise<string | null> {
  if (raw === undefined || raw === null) return null;
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) return null;
  if (!UUID_RE.test(s)) throw new LedgerError("Invalid branchId", 400);
  const r = await db.query(`SELECT 1 FROM branches WHERE id = $1 AND company_id = $2`, [s, companyId]);
  if (!r.rows.length) throw new LedgerError("Branch not found", 400);
  return s;
}

export function parseBranchFilter(raw: string | undefined): string | undefined {
  if (raw === undefined || raw === null || raw.trim() === "") return undefined;
  const s = raw.trim();
  if (!UUID_RE.test(s)) throw new LedgerError("branchId must be a valid UUID", 400);
  return s;
}
