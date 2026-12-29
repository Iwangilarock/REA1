import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError } from "../ledger.js";

export const RECON_MODULES = [
  "SALES_ORDER",
  "DELIVERY_ORDER",
  "SALES_INVOICE",
  "SALES_PAYMENT",
  "PURCHASE_ORDER",
  "GOODS_RECEIPT",
  "PURCHASE_INVOICE",
  "PURCHASE_PAYMENT",
  "BANK_TRANSACTION",
  "JOURNAL",
  "STOCK_OPNAME",
  "ITEM_TRANSFER",
  "ITEM_ADJUSTMENT",
] as const;

type ReconModule = (typeof RECON_MODULES)[number];

export interface ManualReconRow {
  id: string;
  date: string;
  moduleA: string;
  refA: string;
  amountA: string;
  moduleB: string;
  refB: string;
  amountB: string;
  difference: string;
  status: string;
  note: string;
  createdAt: string;
}

function validDate(s: unknown): s is string {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function optDateArg(v: string | undefined): string | undefined {
  if (v === undefined || v === "") return undefined;
  if (!validDate(v)) throw new LedgerError("Invalid date", 400);
  return v;
}

function mapRow(r: Record<string, any>): ManualReconRow {
  return {
    id: r.id,
    date: r.date instanceof Date ? r.date.toISOString().slice(0, 10) : String(r.date).slice(0, 10),
    moduleA: r.module_a,
    refA: r.ref_a,
    amountA: r.amount_a,
    moduleB: r.module_b,
    refB: r.ref_b,
    amountB: r.amount_b,
    difference: r.difference,
    status: r.status,
    note: r.note ?? "",
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
  };
}

async function getRow(db: Queryable, companyId: string, id: string) {
  const r = await db.query(
    `SELECT id, date, module_a, ref_a, amount_a, module_b, ref_b, amount_b,
            difference, status, note, created_at
       FROM manual_reconciliations WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows[0]) throw new LedgerError("Manual reconciliation not found", 404);
  return mapRow(r.rows[0]);
}

function cleanModule(v: unknown, label: string): ReconModule {
  const s = typeof v === "string" ? v.trim().toUpperCase() : "";
  if (!(RECON_MODULES as readonly string[]).includes(s)) {
    throw new LedgerError(`Invalid ${label}: ${String(v ?? "")}`, 400);
  }
  return s as ReconModule;
}

export async function createManualReconciliation(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    date?: string;
    moduleA?: string;
    refA?: string;
    amountA?: string | number;
    moduleB?: string;
    refB?: string;
    amountB?: string | number;
    note?: string;
  },
) {
  const moduleA = cleanModule(body?.moduleA, "moduleA");
  const moduleB = cleanModule(body?.moduleB, "moduleB");
  if (moduleA === moduleB) throw new LedgerError("moduleA and moduleB must differ", 400);
  const refA = String(body?.refA ?? "").trim();
  const refB = String(body?.refB ?? "").trim();
  if (!refA) throw new LedgerError("refA required", 400);
  if (!refB) throw new LedgerError("refB required", 400);
  if (body?.amountA === undefined || body?.amountA === null || body?.amountA === "") {
    throw new LedgerError("amountA required", 400);
  }
  if (body?.amountB === undefined || body?.amountB === null || body?.amountB === "") {
    throw new LedgerError("amountB required", 400);
  }
  const amountA = dec(body.amountA as string | number);
  const amountB = dec(body.amountB as string | number);
  const difference = amountA - amountB;
  const status = difference === 0n ? "MATCHED" : "DIFFERENCE";
  const date = body?.date === undefined || body?.date === "" ? new Date().toISOString().slice(0, 10) : body.date;
  if (!validDate(date)) throw new LedgerError("Invalid date", 400);

  const dup = await db.query(
    `SELECT id FROM manual_reconciliations
      WHERE company_id = $1 AND module_a = $2 AND ref_a = $3 AND module_b = $4 AND ref_b = $5
        AND status <> 'VOID'`,
    [ctx.companyId, moduleA, refA, moduleB, refB],
  );
  if (dup.rows[0]) throw new LedgerError("Reconciliation pair already exists", 409);

  const id = randomUUID();
  await db.query(
    `INSERT INTO manual_reconciliations
       (id, company_id, date, module_a, ref_a, amount_a, module_b, ref_b, amount_b,
        difference, status, note, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [
      id,
      ctx.companyId,
      date,
      moduleA,
      refA,
      fmt(amountA),
      moduleB,
      refB,
      fmt(amountB),
      fmt(difference),
      status,
      String(body?.note ?? ""),
      ctx.userId,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "manual_reconciliation",
    entityId: id,
    detail: { moduleA, refA, moduleB, refB, difference: fmt(difference), status },
  });
  return getRow(db, ctx.companyId, id);
}

export async function voidManualReconciliation(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const row = await getRow(db, ctx.companyId, id);
  if (row.status === "VOID") throw new LedgerError("Manual reconciliation already void", 400);
  await db.query(`UPDATE manual_reconciliations SET status = 'VOID' WHERE id = $1 AND company_id = $2`, [
    id,
    ctx.companyId,
  ]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "manual_reconciliation",
    entityId: id,
  });
  return getRow(db, ctx.companyId, id);
}

export async function listManualReconciliations(
  db: Queryable,
  companyId: string,
  filters: { from?: string; to?: string; moduleA?: string; moduleB?: string; status?: string; ref?: string } = {},
) {
  const from = optDateArg(filters.from);
  const to = optDateArg(filters.to);
  const where = ["company_id = $1"];
  const params: unknown[] = [companyId];
  if (from) where.push(`date >= $${params.push(from)}`);
  if (to) where.push(`date <= $${params.push(to)}`);
  if (filters.moduleA) where.push(`module_a = $${params.push(cleanModule(filters.moduleA, "moduleA"))}`);
  if (filters.moduleB) where.push(`module_b = $${params.push(cleanModule(filters.moduleB, "moduleB"))}`);
  if (filters.status) {
    const st = filters.status.trim().toUpperCase();
    if (!["MATCHED", "DIFFERENCE", "VOID"].includes(st)) {
      throw new LedgerError("Invalid status", 400);
    }
    where.push(`status = $${params.push(st)}`);
  }
  if (filters.ref) {
    const p = `%${filters.ref}%`;
    where.push(`(ref_a ILIKE $${params.length + 1} OR ref_b ILIKE $${params.length + 1})`);
    params.push(p);
  }
  const cond = where.join(" AND ");
  const r = await db.query(
    `SELECT id, date, module_a, ref_a, amount_a, module_b, ref_b, amount_b,
            difference, status, note, created_at
       FROM manual_reconciliations
      WHERE ${cond}
      ORDER BY date DESC, created_at DESC`,
    params,
  );
  const t = await db.query<{
    pairs: string; matched: string; difference: string; difference_total: string;
    amount_a: string; amount_b: string;
  }>(
    `SELECT COUNT(*)::text AS pairs,
            COUNT(*) FILTER (WHERE status = 'MATCHED')::text AS matched,
            COUNT(*) FILTER (WHERE status = 'DIFFERENCE')::text AS difference,
            COALESCE(SUM(ABS(difference)) FILTER (WHERE status = 'DIFFERENCE'), 0)::text AS difference_total,
            COALESCE(SUM(amount_a), 0)::text AS amount_a,
            COALESCE(SUM(amount_b), 0)::text AS amount_b
       FROM manual_reconciliations WHERE ${cond} AND status <> 'VOID'`,
    params,
  );
  const tr = t.rows[0];
  return {
    data: r.rows.map(mapRow),
    totals: {
      pairs: Number(tr?.pairs ?? 0),
      matched: Number(tr?.matched ?? 0),
      difference: Number(tr?.difference ?? 0),
      differenceTotal: fmt(dec(tr?.difference_total ?? "0")),
      amountA: fmt(dec(tr?.amount_a ?? "0")),
      amountB: fmt(dec(tr?.amount_b ?? "0")),
    },
  };
}

export function manualReconciliationsCsv(result: Awaited<ReturnType<typeof listManualReconciliations>>) {
  return {
    header: [
      "Tanggal",
      "Modul A",
      "Ref A",
      "Nilai A",
      "Modul B",
      "Ref B",
      "Nilai B",
      "Selisih",
      "Status",
      "Catatan",
    ],
    rows: result.data.map((r) => [
      r.date,
      r.moduleA,
      r.refA,
      r.amountA,
      r.moduleB,
      r.refB,
      r.amountB,
      r.difference,
      r.status,
      r.note,
    ]),
  };
}
