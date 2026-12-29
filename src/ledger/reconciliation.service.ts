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

// F206: sumber dokumen per modul untuk tautan otomatis (ref, date, amount, status).
const SOURCE_SQL: Record<ReconModule, string> = {
  SALES_ORDER: `SELECT number AS ref, date, total AS amount, status FROM sales_orders WHERE company_id = $1`,
  DELIVERY_ORDER: `SELECT number AS ref, date, total AS amount, status FROM deliveries WHERE company_id = $1`,
  SALES_INVOICE: `SELECT number AS ref, date, total AS amount, status FROM sales_invoices WHERE company_id = $1`,
  SALES_PAYMENT: `SELECT number AS ref, date, amount, status FROM sales_receipts WHERE company_id = $1`,
  PURCHASE_ORDER: `SELECT number AS ref, date, total AS amount, status FROM purchase_orders WHERE company_id = $1`,
  GOODS_RECEIPT: `SELECT number AS ref, date, total AS amount, status FROM goods_receipts WHERE company_id = $1`,
  PURCHASE_INVOICE: `SELECT number AS ref, date, total AS amount, status FROM purchase_invoices WHERE company_id = $1`,
  PURCHASE_PAYMENT: `SELECT number AS ref, date, amount, status FROM purchase_payments WHERE company_id = $1`,
  BANK_TRANSACTION: `SELECT COALESCE(NULLIF(ref, ''), id::text) AS ref, date, amount, status FROM cash_transactions WHERE company_id = $1`,
  JOURNAL: `SELECT j.number AS ref, j.date,
                   COALESCE((SELECT SUM(l.debit) FROM journal_lines l WHERE l.journal_id = j.id), 0) AS amount,
                   j.status
              FROM journals j WHERE j.company_id = $1`,
  STOCK_OPNAME: `SELECT o.number AS ref, o.date,
                        COALESCE((SELECT SUM(l.amount) FROM stock_opname_lines l WHERE l.opname_id = o.id), 0) AS amount,
                        o.status
                   FROM stock_opnames o WHERE o.company_id = $1`,
  ITEM_TRANSFER: `SELECT number AS ref, date, amount, status FROM item_transfers WHERE company_id = $1`,
  ITEM_ADJUSTMENT: `SELECT m.id::text AS ref, m.date, ABS(m.amount) AS amount, 'POSTED' AS status
                      FROM item_movements m LEFT JOIN journals j ON j.id = m.journal_id
                     WHERE m.company_id = $1 AND m.type = 'ADJUSTMENT' AND m.ref_type = 'ADJ'
                       AND COALESCE(j.status, 'POSTED') <> 'VOID'`,
};

export interface ReconSource {
  ref: string;
  date: string;
  amount: string;
}

async function queryReconSources(
  db: Queryable,
  companyId: string,
  module: ReconModule,
  filters: { from?: string; to?: string; ref?: string } = {},
): Promise<ReconSource[]> {
  const params: unknown[] = [companyId];
  const conds = ["status <> 'VOID'"];
  if (filters.ref !== undefined) conds.push(`ref = $${params.push(filters.ref)}`);
  if (filters.from !== undefined) conds.push(`date >= $${params.push(filters.from)}::date`);
  if (filters.to !== undefined) conds.push(`date <= $${params.push(filters.to)}::date`);
  const r = await db.query(
    `SELECT ref, date, amount FROM (${SOURCE_SQL[module]}) s WHERE ${conds.join(" AND ")} ORDER BY date, ref`,
    params,
  );
  return r.rows.map((x: Record<string, any>) => ({
    ref: String(x.ref),
    date: x.date instanceof Date ? x.date.toISOString().slice(0, 10) : String(x.date).slice(0, 10),
    amount: String(x.amount),
  }));
}

// Dokumen sumber tunggal berdasarkan modul + nomor ref.
export async function resolveReconSource(
  db: Queryable,
  companyId: string,
  module: ReconModule,
  ref: string,
): Promise<ReconSource | null> {
  const rows = await queryReconSources(db, companyId, module, { ref });
  return rows[0] ?? null;
}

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
  const hasAmountA = body?.amountA !== undefined && body?.amountA !== null && body?.amountA !== "";
  const hasAmountB = body?.amountB !== undefined && body?.amountB !== null && body?.amountB !== "";
  let linkedA = false;
  let linkedB = false;
  let resolvedDateA: string | undefined;
  let resolvedDateB: string | undefined;
  let amountA: bigint;
  let amountB: bigint;
  if (hasAmountA) {
    amountA = dec(body.amountA as string | number);
  } else {
    const src = await resolveReconSource(db, ctx.companyId, moduleA, refA);
    if (!src) throw new LedgerError("amountA required", 400);
    amountA = dec(src.amount);
    linkedA = true;
    resolvedDateA = src.date;
  }
  if (hasAmountB) {
    amountB = dec(body.amountB as string | number);
  } else {
    const src = await resolveReconSource(db, ctx.companyId, moduleB, refB);
    if (!src) throw new LedgerError("amountB required", 400);
    amountB = dec(src.amount);
    linkedB = true;
    resolvedDateB = src.date;
  }
  const difference = amountA - amountB;
  const status = difference === 0n ? "MATCHED" : "DIFFERENCE";
  const date =
    body?.date === undefined || body?.date === ""
      ? (resolvedDateA ?? resolvedDateB ?? new Date().toISOString().slice(0, 10))
      : body.date;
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
    detail: { moduleA, refA, moduleB, refB, difference: fmt(difference), status, linkedA, linkedB },
  });
  return { ...(await getRow(db, ctx.companyId, id)), linked: { a: linkedA, b: linkedB } };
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


export interface ReconCandidate {
  date: string;
  dateA: string;
  dateB: string;
  moduleA: string;
  refA: string;
  amountA: string;
  moduleB: string;
  refB: string;
  amountB: string;
  difference: string;
  exact: boolean;
  daysApart: number;
}

function diffDays(a: string, b: string) {
  return Math.round(Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86400000);
}

function pairKey(ma: string, ra: string, mb: string, rb: string) {
  return ma < mb ? `${ma}|${ra}|${mb}|${rb}` : `${mb}|${rb}|${ma}|${ra}`;
}

// F206: kandidat pasangan dokumen dari modul A dan B untuk rekonsiliasi manual.
export async function reconcileCandidates(
  db: Queryable,
  companyId: string,
  filters: {
    moduleA?: string;
    moduleB?: string;
    from?: string;
    to?: string;
    tolerance?: string | number;
    days?: string | number;
  } = {},
) {
  const moduleA = cleanModule(filters.moduleA, "moduleA");
  const moduleB = cleanModule(filters.moduleB, "moduleB");
  if (moduleA === moduleB) throw new LedgerError("moduleA and moduleB must differ", 400);
  const from = optDateArg(filters.from);
  const to = optDateArg(filters.to);
  const tolRaw = filters.tolerance === undefined || filters.tolerance === "" ? 0 : filters.tolerance;
  const tolerance = dec(tolRaw as string | number);
  if (tolerance < 0n) throw new LedgerError("tolerance must be non-negative", 400);
  const daysRaw = filters.days === undefined || filters.days === "" ? 7 : Number(filters.days);
  if (!Number.isInteger(daysRaw) || daysRaw < 0) {
    throw new LedgerError("days must be a non-negative integer", 400);
  }

  const [aRows, bRows] = await Promise.all([
    queryReconSources(db, companyId, moduleA, { from, to }),
    queryReconSources(db, companyId, moduleB, { from, to }),
  ]);
  const ex = await db.query(
    `SELECT module_a, ref_a, module_b, ref_b FROM manual_reconciliations
      WHERE company_id = $1 AND status <> 'VOID'
        AND ((module_a = $2 AND module_b = $3) OR (module_a = $3 AND module_b = $2))`,
    [companyId, moduleA, moduleB],
  );
  const existing = new Set(
    ex.rows.map((r: Record<string, any>) => pairKey(String(r.module_a), String(r.ref_a), String(r.module_b), String(r.ref_b))),
  );

  const usedB = new Set<string>();
  const data: ReconCandidate[] = [];
  for (const a of aRows) {
    const aAmt = dec(a.amount);
    let best: { b: ReconSource; absDiff: bigint; dayDiff: number } | null = null;
    for (const b of bRows) {
      if (usedB.has(b.ref)) continue;
      if (existing.has(pairKey(moduleA, a.ref, moduleB, b.ref))) continue;
      const d = aAmt - dec(b.amount);
      const absDiff = d < 0n ? -d : d;
      if (absDiff > tolerance) continue;
      const dayDiff = diffDays(a.date, b.date);
      if (dayDiff > daysRaw) continue;
      if (
        !best ||
        absDiff < best.absDiff ||
        (absDiff === best.absDiff && (dayDiff < best.dayDiff || (dayDiff === best.dayDiff && b.ref < best.b.ref)))
      ) {
        best = { b, absDiff, dayDiff };
      }
    }
    if (!best) continue;
    usedB.add(best.b.ref);
    const diff = aAmt - dec(best.b.amount);
    data.push({
      date: a.date,
      dateA: a.date,
      dateB: best.b.date,
      moduleA,
      refA: a.ref,
      amountA: fmt(aAmt),
      moduleB,
      refB: best.b.ref,
      amountB: fmt(dec(best.b.amount)),
      difference: fmt(diff),
      exact: best.absDiff === 0n,
      daysApart: best.dayDiff,
    });
  }
  return {
    data,
    totals: {
      candidates: data.length,
      exact: data.filter((c) => c.exact).length,
      near: data.filter((c) => !c.exact).length,
    },
  };
}

// F206: buat rekonsiliasi manual otomatis dari pasangan kandidat.
export async function autoReconcileManual(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    moduleA?: string;
    moduleB?: string;
    from?: string;
    to?: string;
    tolerance?: string | number;
    days?: string | number;
    note?: string;
  } = {},
) {
  const result = await reconcileCandidates(db, ctx.companyId, body);
  const created = [];
  for (const c of result.data) {
    created.push(
      await createManualReconciliation(db, ctx, {
        date: c.date,
        moduleA: c.moduleA,
        refA: c.refA,
        amountA: c.amountA,
        moduleB: c.moduleB,
        refB: c.refB,
        amountB: c.amountB,
        note: body.note ?? "Auto-match F206",
      }),
    );
  }
  return { created: created.length, data: created };
}
