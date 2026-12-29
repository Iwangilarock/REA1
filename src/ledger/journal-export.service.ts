import type { Queryable } from "../db.js";
import { dec, fmt, LedgerError } from "../ledger.js";

export interface JournalExportFilter {
  from?: string;
  to?: string;
  accountId?: string;
  source?: string;
  status?: string;
}

function dateStr(v: string | Date | null | undefined): string {
  if (v === null || v === undefined) return "";
  return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const JOURNAL_CSV_HEADER = [
  "Tanggal",
  "Nomor Jurnal",
  "Sumber",
  "Status",
  "Memo",
  "Kode Akun",
  "Nama Akun",
  "Cabang",
  "Departemen",
  "Proyek",
  "Debit",
  "Kredit",
];

// ponytail: exports every matching journal line in one shot (no paging); table view already pages via /journals
export async function journalLinesReport(
  db: Queryable,
  companyId: string,
  f: JournalExportFilter,
): Promise<{ rows: (string | number)[][]; totals: { lines: number; debit: string; credit: string } }> {
  const where: string[] = ["j.company_id = $1"];
  const params: unknown[] = [companyId];
  if (f.from) { params.push(f.from); where.push(`j.date >= $${params.length}`); }
  if (f.to) { params.push(f.to); where.push(`j.date <= $${params.length}`); }
  if (f.source) { params.push(f.source); where.push(`j.source = $${params.length}`); }
  if (f.status) {
    const st = f.status.toUpperCase();
    if (st !== "POSTED" && st !== "VOID") throw new LedgerError("Invalid status", 400);
    params.push(st);
    where.push(`j.status = $${params.length}`);
  }
  if (f.accountId) {
    if (!UUID_RE.test(f.accountId)) throw new LedgerError("Invalid accountId", 400);
    params.push(f.accountId);
    where.push(`jl.account_id = $${params.length}`);
  }
  const res = await db.query<{
    date: string | Date;
    number: string;
    source: string;
    status: string;
    memo: string;
    code: string;
    name: string;
    branch_name: string | null;
    department_name: string | null;
    project_name: string | null;
    debit: string;
    credit: string;
  }>(
    `SELECT j.date, j.number, j.source, j.status, j.memo,
            a.code, a.name,
            b.name AS branch_name, d.name AS department_name, p.name AS project_name,
            jl.debit, jl.credit
       FROM journal_lines jl
       JOIN journals j ON j.id = jl.journal_id
       JOIN accounts a ON a.id = jl.account_id
       LEFT JOIN branches b ON b.id = jl.branch_id
       LEFT JOIN departments d ON d.id = jl.department_id
       LEFT JOIN projects p ON p.id = jl.project_id
      WHERE ${where.join(" AND ")}
      ORDER BY j.date, j.number, jl.id`,
    params,
  );
  let totalDebit = 0n;
  let totalCredit = 0n;
  const rows = res.rows.map((r) => {
    const d = dec(r.debit);
    const c = dec(r.credit);
    totalDebit += d;
    totalCredit += c;
    return [
      dateStr(r.date),
      r.number,
      r.source,
      r.status,
      r.memo,
      r.code,
      r.name,
      r.branch_name ?? "",
      r.department_name ?? "",
      r.project_name ?? "",
      fmt(d),
      fmt(c),
    ];
  });
  return {
    rows,
    totals: { lines: rows.length, debit: fmt(totalDebit), credit: fmt(totalCredit) },
  };
}
