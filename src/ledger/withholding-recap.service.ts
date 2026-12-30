import type { Queryable } from "../db.js";
import { dec, fmt, LedgerError } from "../ledger.js";
import { parseBranchFilter } from "./tax-branch.js";

// F214: Rekap PPh potong/pungut lintas jenis per masa (PPh 21/23/15/4(2)/22/24/26/Final).
// Menyatukan pph21_withholdings + pph23_withholdings + pph_final_withholdings menjadi satu tabel
// untuk rekap 1721 / SPT 23 / 15 / 4(2) dan konsiliasi sebelum pelaporan.
export type WithholdingKind = "PPH21" | "PPH23" | "PPH15" | "PPH42" | "PPH22" | "PPH24" | "PPH26" | "PPH_FINAL";
export type WithholdingDir = "WITHHELD" | "RECEIVED";

export const WITHHOLDING_KINDS: WithholdingKind[] = [
  "PPH21", "PPH23", "PPH15", "PPH42", "PPH22", "PPH24", "PPH26", "PPH_FINAL",
];

const KIND_LABEL: Record<WithholdingKind, string> = {
  PPH21: "PPh 21",
  PPH23: "PPh 23",
  PPH15: "PPh 15",
  PPH42: "PPh 4(2)",
  PPH22: "PPh 22",
  PPH24: "PPh 24",
  PPH26: "PPh 26",
  PPH_FINAL: "PPh Final",
};

export interface WithholdingRecapOpts {
  year?: string;
  month?: string;
  kind?: string;
  type?: string;
  branchId?: string;
}

export interface WithholdingRecapRow {
  month: string;
  kind: WithholdingKind;
  label: string;
  type: WithholdingDir;
  directionLabel: string;
  count: number;
  base: string;
  amount: string;
}

function normalizeKind(v: string | undefined): WithholdingKind | undefined {
  if (v === undefined || v === null || v.trim() === "") return undefined;
  const k = v.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  const map: Record<string, WithholdingKind> = {
    PPH21: "PPH21", "21": "PPH21",
    PPH23: "PPH23", "23": "PPH23",
    PPH15: "PPH15", "15": "PPH15",
    PPH42: "PPH42", "42": "PPH42",
    PPH22: "PPH22", "22": "PPH22",
    PPH24: "PPH24", "24": "PPH24",
    PPH26: "PPH26", "26": "PPH26",
    PPHFINAL: "PPH_FINAL", FINAL: "PPH_FINAL",
  };
  const hit = map[k];
  if (!hit) {
    throw new LedgerError("kind must be one of PPH21, PPH23, PPH15, PPH42, PPH22, PPH24, PPH26, PPH_FINAL", 400);
  }
  return hit;
}

function normalizeType(v: string | undefined): "ALL" | WithholdingDir {
  const t = (v ?? "ALL").trim().toUpperCase();
  if (t === "ALL") return "ALL";
  if (t === "WITHHELD" || t === "RECEIVED") return t;
  throw new LedgerError("type must be ALL, WITHHELD, or RECEIVED", 400);
}

export async function withholdingRecap(db: Queryable, companyId: string, opts: WithholdingRecapOpts = {}) {
  const month = opts.month !== undefined && opts.month.trim() !== "" ? opts.month.trim() : undefined;
  if (month !== undefined && !/^\d{4}-\d{2}$/.test(month)) {
    throw new LedgerError("month must be YYYY-MM", 400);
  }
  const year = opts.year !== undefined && opts.year.trim() !== "" ? opts.year.trim() : undefined;
  if (year !== undefined && !/^\d{4}$/.test(year)) {
    throw new LedgerError("year must be YYYY", 400);
  }
  if (month !== undefined && year !== undefined) {
    throw new LedgerError("use month or year, not both", 400);
  }
  const kind = normalizeKind(opts.kind);
  const type = normalizeType(opts.type);
  const branchId = parseBranchFilter(opts.branchId);

  const params: unknown[] = [companyId];
  const outer: string[] = [];
  if (month !== undefined) {
    params.push(month);
    outer.push(`month = $${params.length}`);
  }
  if (year !== undefined) {
    params.push(year);
    outer.push(`substr(month, 1, 4) = $${params.length}`);
  }
  if (kind !== undefined) {
    params.push(kind);
    outer.push(`kind = $${params.length}`);
  }
  if (type !== "ALL") {
    params.push(type);
    outer.push(`type = $${params.length}`);
  }
  if (branchId) {
    params.push(branchId);
    outer.push(`branch_id = $${params.length}`);
  }

  const r = await db.query<{
    month: string; kind: WithholdingKind; type: WithholdingDir;
    count: number; base: string; amount: string;
  }>(
    `WITH w AS (
       SELECT to_char(date, 'YYYY-MM') AS month,
              CASE tax_kind WHEN 'PPH_26' THEN 'PPH26' ELSE 'PPH21' END AS kind,
              type, gross_amount AS base, amount, branch_id
         FROM pph21_withholdings
        WHERE company_id = $1 AND status = 'POSTED'
       UNION ALL
       SELECT to_char(date, 'YYYY-MM'), 'PPH23', type, base_amount, amount, branch_id
         FROM pph23_withholdings
        WHERE company_id = $1 AND status = 'POSTED'
       UNION ALL
       SELECT to_char(date, 'YYYY-MM'),
              CASE tax_kind
                WHEN 'PPH_FINAL' THEN 'PPH_FINAL'
                WHEN 'PPH_4_2' THEN 'PPH42'
                WHEN 'PPH_15' THEN 'PPH15'
                WHEN 'PPH_22' THEN 'PPH22'
                WHEN 'PPH_24' THEN 'PPH24'
                WHEN 'PPH_26' THEN 'PPH26'
                ELSE tax_kind
              END,
              type, base_amount, amount, branch_id
         FROM pph_final_withholdings
        WHERE company_id = $1 AND status = 'POSTED'
     )
     SELECT month, kind, type, count(*)::int AS count, sum(base) AS base, sum(amount) AS amount
       FROM w
      ${outer.length ? `WHERE ${outer.join(" AND ")}` : ""}
      GROUP BY month, kind, type
      ORDER BY month, kind, type`,
    params,
  );

  const rows: WithholdingRecapRow[] = [];
  const summary = { count: 0, base: 0n, amount: 0n };
  const byKind = new Map<WithholdingKind, { count: number; base: bigint; amount: bigint }>();
  const byType = new Map<WithholdingDir, { count: number; base: bigint; amount: bigint }>();
  for (const row of r.rows) {
    const base = dec(row.base);
    const amount = dec(row.amount);
    const count = Number(row.count);
    summary.count += count;
    summary.base += base;
    summary.amount += amount;
    const kb = byKind.get(row.kind) ?? { count: 0, base: 0n, amount: 0n };
    kb.count += count; kb.base += base; kb.amount += amount;
    byKind.set(row.kind, kb);
    const tb = byType.get(row.type) ?? { count: 0, base: 0n, amount: 0n };
    tb.count += count; tb.base += base; tb.amount += amount;
    byType.set(row.type, tb);
    rows.push({
      month: row.month,
      kind: row.kind,
      label: KIND_LABEL[row.kind] ?? row.kind,
      type: row.type,
      directionLabel: row.type === "WITHHELD" ? "Dipotong" : "Diterima",
      count,
      base: fmt(base),
      amount: fmt(amount),
    });
  }

  const kindTotals = WITHHOLDING_KINDS.filter((k) => byKind.has(k)).map((k) => {
    const b = byKind.get(k)!;
    return { kind: k, label: KIND_LABEL[k], count: b.count, base: fmt(b.base), amount: fmt(b.amount) };
  });
  const dirBucket = (d: WithholdingDir) => {
    const b = byType.get(d) ?? { count: 0, base: 0n, amount: 0n };
    return { count: b.count, base: fmt(b.base), amount: fmt(b.amount) };
  };

  return {
    filters: {
      year: year ?? null,
      month: month ?? null,
      kind: kind ?? null,
      type,
      branchId: branchId ?? null,
    },
    count: rows.length,
    summary: { count: summary.count, base: fmt(summary.base), amount: fmt(summary.amount) },
    byKind: kindTotals,
    byType: { withheld: dirBucket("WITHHELD"), received: dirBucket("RECEIVED") },
    rows,
  };
}

export async function withholdingRecapCsv(db: Queryable, companyId: string, opts: WithholdingRecapOpts = {}) {
  const rep = await withholdingRecap(db, companyId, opts);
  const period = rep.filters.month ? `-${rep.filters.month}` : rep.filters.year ? `-${rep.filters.year}` : "";
  const kindSlug = rep.filters.kind ? `-${rep.filters.kind.toLowerCase()}` : "";
  return {
    filename: `rekap-pajak-potong${period}${kindSlug}.csv`,
    header: ["Bulan", "Jenis Pajak", "Arah", "Jumlah", "DPP", "Pajak"],
    rows: rep.rows.map((r) => [
      r.month, r.label, r.directionLabel, String(r.count), r.base, r.amount,
    ]),
  };
}
