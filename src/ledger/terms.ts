import type { Queryable } from "../db.js";
import { LedgerError } from "../ledger.js";

export function isValidDateStr(s: string | undefined | null): s is string {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export function addDaysUtc(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export async function resolveDueDate(
  db: Queryable,
  companyId: string,
  date: string,
  paymentTermId?: string | null,
  dueDate?: string | null,
): Promise<{ dueDate: string; paymentTermId: string | null }> {
  if (!isValidDateStr(date)) throw new LedgerError("Invalid date", 400);
  if (paymentTermId) {
    const r = await db.query<{ days: number; final_days: number }>(
      `SELECT pt.days, COALESCE(MAX(pti.days), pt.days) AS final_days
         FROM payment_terms pt
         LEFT JOIN payment_term_installments pti ON pti.payment_term_id = pt.id
        WHERE pt.id = $1 AND pt.company_id = $2
        GROUP BY pt.id, pt.days`,
      [paymentTermId, companyId],
    );
    const term = r.rows[0];
    if (!term) throw new LedgerError("Payment term not found", 404);
    return { dueDate: addDaysUtc(date, Number(term.final_days)), paymentTermId };
  }
  if (dueDate) {
    if (!isValidDateStr(dueDate)) throw new LedgerError("Invalid dueDate", 400);
    return { dueDate, paymentTermId: null };
  }
  return { dueDate: date, paymentTermId: null };
}
