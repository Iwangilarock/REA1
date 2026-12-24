import type { Queryable } from "../db.js";
import { dec, fmt, LedgerError } from "../ledger.js";
import { createPeriodClosing } from "./period-closings.service.js";
import { createDepreciationRun } from "./fixed-assets.service.js";
import { createFxRevaluation } from "./multicurrency.service.js";
import { runDueRecurringTransactions } from "./recurring.service.js";

const ALL_STEPS = ["recurring", "depreciation", "fx", "closing"] as const;
type StepName = (typeof ALL_STEPS)[number];

function isPeriod(p: unknown): p is string {
  return typeof p === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(p);
}

function periodRange(period: string): { from: string; to: string } {
  const [y, m] = period.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${period}-01`, to: `${period}-${String(last).padStart(2, "0")}` };
}

function dateOnly(v: string | Date): string {
  return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
}

interface NegativeStockRow {
  item_id: string;
  item_code: string;
  item_name: string;
  warehouse_name: string;
  qty: string;
}

async function negativeStockRows(
  db: Queryable,
  companyId: string,
  periodEnd: string,
): Promise<NegativeStockRow[]> {
  const r = await db.query<NegativeStockRow>(
    `SELECT m.item_id, i.code AS item_code, i.name AS item_name, w.name AS warehouse_name,
            COALESCE(SUM(CASE WHEN m.type = 'OUT' THEN -m.qty ELSE m.qty END), 0) AS qty
       FROM item_movements m
       JOIN items i ON i.id = m.item_id
       JOIN warehouses w ON w.id = m.warehouse_id
      WHERE m.company_id = $1 AND m.date <= $2
      GROUP BY m.item_id, i.code, i.name, w.name
     HAVING COALESCE(SUM(CASE WHEN m.type = 'OUT' THEN -m.qty ELSE m.qty END), 0) < 0
      ORDER BY i.code, w.name`,
    [companyId, periodEnd],
  );
  return r.rows;
}

async function isClosed(db: Queryable, companyId: string, period: string): Promise<boolean> {
  const r = await db.query(
    `SELECT 1 FROM period_closings WHERE company_id = $1 AND period = $2`,
    [companyId, period],
  );
  return r.rows.length > 0;
}

export async function previewMonthEnd(db: Queryable, companyId: string, periodRaw?: string) {
  if (!isPeriod(periodRaw)) throw new LedgerError("Invalid period", 400);
  const period = periodRaw;
  const { from: periodStart, to: periodEnd } = periodRange(period);
  const closed = await isClosed(db, companyId, period);
  const neg = await negativeStockRows(db, companyId, periodEnd);
  const due = await db.query<{ id: string; name: string; next_date: string | Date }>(
    `SELECT id, name, next_date FROM recurring_transactions
      WHERE company_id = $1 AND is_active = true AND next_date <= $2
      ORDER BY next_date, id`,
    [companyId, periodEnd],
  );
  const latest = await db.query<{ period: string | null }>(
    `SELECT max(period) AS period FROM period_closings WHERE company_id = $1`,
    [companyId],
  );
  const maxPeriod = latest.rows[0]?.period ?? null;
  return {
    period,
    periodStart,
    periodEnd,
    closed,
    negativeStock: neg.map((r) => ({
      itemId: r.item_id,
      itemCode: r.item_code,
      itemName: r.item_name,
      warehouseName: r.warehouse_name,
      qty: fmt(dec(r.qty)),
    })),
    dueRecurrings: due.rows.map((r) => ({
      id: r.id,
      name: r.name,
      nextDate: dateOnly(r.next_date),
    })),
    nextClosingAllowed: !maxPeriod || period > maxPeriod,
  };
}

export async function processMonthEnd(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { period?: string; steps?: string[]; memo?: string },
) {
  if (!isPeriod(body?.period)) throw new LedgerError("Invalid period", 400);
  const period = body.period;
  const requested = body?.steps === undefined || body?.steps === null ? [...ALL_STEPS] : body.steps;
  if (!Array.isArray(requested)) throw new LedgerError("Invalid step", 400);
  for (const s of requested) {
    if (!ALL_STEPS.includes(s as StepName)) throw new LedgerError("Invalid step", 400);
  }
  const selected = ALL_STEPS.filter((s) => requested.includes(s));
  const { to: periodEnd } = periodRange(period);

  const neg = await negativeStockRows(db, ctx.companyId, periodEnd);
  if (neg.length > 0) {
    const r = neg[0];
    throw new LedgerError(
      `Stok minus: ${r.item_code} ${r.item_name} di ${r.warehouse_name} = ${fmt(dec(r.qty))}`,
      400,
    );
  }

  const steps: {
    name: StepName;
    status: "DONE" | "SKIPPED" | "ERROR";
    message?: string;
    [key: string]: unknown;
  }[] = [];

  for (const step of selected) {
    if (step === "recurring") {
      const res = await runDueRecurringTransactions(db, ctx, { asOf: periodEnd });
      const errors = res.processed.filter((p) => p.status === "ERROR");
      if (res.count === 0) {
        steps.push({
          name: "recurring",
          status: "SKIPPED",
          count: 0,
          items: res.processed,
          message: "Tidak ada transaksi berulang jatuh tempo",
        });
      } else if (errors.length > 0) {
        steps.push({
          name: "recurring",
          status: "ERROR",
          count: res.count,
          items: res.processed,
          message: errors.map((e) => `${e.name}: ${e.message ?? "ERROR"}`).join("; "),
        });
        break;
      } else {
        steps.push({
          name: "recurring",
          status: "DONE",
          count: res.count,
          items: res.processed,
        });
      }
    } else if (step === "depreciation") {
      try {
        const res = await createDepreciationRun(db, ctx, { date: periodEnd });
        steps.push({
          name: "depreciation",
          status: "DONE",
          number: res.number,
          totalAmount: res.total,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg === "No depreciable assets") {
          steps.push({ name: "depreciation", status: "SKIPPED", message: msg });
        } else {
          steps.push({ name: "depreciation", status: "ERROR", message: msg });
          break;
        }
      }
    } else if (step === "fx") {
      try {
        const res = await createFxRevaluation(db, ctx, { date: periodEnd });
        steps.push({ name: "fx", status: "DONE", number: res.number });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg === "No revaluation difference") {
          steps.push({ name: "fx", status: "SKIPPED", message: msg });
        } else if (msg === "Revaluation already exists for this date") {
          steps.push({ name: "fx", status: "SKIPPED", message: "Revaluasi sudah ada" });
        } else {
          steps.push({ name: "fx", status: "ERROR", message: msg });
          break;
        }
      }
    } else {
      if (await isClosed(db, ctx.companyId, period)) {
        steps.push({ name: "closing", status: "SKIPPED", message: "Periode sudah ditutup" });
      } else {
        try {
          const res = await createPeriodClosing(db, ctx, {
            period,
            memo: body?.memo || `Proses akhir bulan ${period}`,
          });
          steps.push({
            name: "closing",
            status: "DONE",
            closingId: res.id,
            journalNumber: res.journalNumber,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          steps.push({ name: "closing", status: "ERROR", message: msg });
          break;
        }
      }
    }
  }

  const closed = await isClosed(db, ctx.companyId, period);
  const ok = !steps.some((s) => s.status === "ERROR");
  return { period, ok, steps, closed };
}
