import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError } from "../ledger.js";
import { isValidDateStr } from "./terms.js";
import { requireDimension, type DimensionType } from "./dimension-reports.service.js";

const DIMENSION_TABLE: Record<DimensionType, { table: string; label: string }> = {
  branch: { table: "branches", label: "Branch" },
  department: { table: "departments", label: "Department" },
  project: { table: "projects", label: "Project" },
};

interface OpeningRow {
  id: string;
  company_id: string;
  dimension_type: DimensionType;
  dimension_id: string;
  account_id: string;
  debit: string;
  credit: string;
  as_of_date: string | Date;
  dimension_name?: string | null;
  account_code?: string;
  account_name?: string;
}

function dateOnly(v: string | Date | null): string | null {
  if (v === null || v === undefined) return null;
  return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
}

function openingJson(r: OpeningRow) {
  const debit = dec(r.debit);
  const credit = dec(r.credit);
  return {
    id: r.id,
    companyId: r.company_id,
    dimensionType: r.dimension_type,
    dimensionId: r.dimension_id,
    dimensionName: r.dimension_name ?? null,
    accountId: r.account_id,
    accountCode: r.account_code ?? null,
    accountName: r.account_name ?? null,
    debit: fmt(debit),
    credit: fmt(credit),
    net: fmt(debit - credit),
    asOfDate: dateOnly(r.as_of_date),
  };
}

async function assertDimensionExists(
  db: Queryable,
  companyId: string,
  dimension: DimensionType,
  dimensionId: string,
) {
  const meta = DIMENSION_TABLE[dimension];
  const r = await db.query(`SELECT 1 FROM ${meta.table} WHERE id = $1 AND company_id = $2`, [
    dimensionId,
    companyId,
  ]);
  if (!r.rows.length) throw new LedgerError(`${meta.label} not found`, 404);
}

export async function listDimensionOpenings(
  db: Queryable,
  companyId: string,
  dimensionRaw?: string,
  dimensionId?: string,
) {
  const dimension = requireDimension(dimensionRaw ?? "branch");
  const meta = DIMENSION_TABLE[dimension];
  const params: unknown[] = [companyId, dimension];
  let extra = "";
  if (dimensionId) {
    params.push(dimensionId);
    extra = ` AND o.dimension_id = $${params.length}`;
  }
  const r = await db.query<OpeningRow>(
    `SELECT o.id, o.company_id, o.dimension_type, o.dimension_id, o.account_id, o.debit, o.credit,
            o.as_of_date, m.name AS dimension_name, a.code AS account_code, a.name AS account_name
       FROM dimension_opening_balances o
       LEFT JOIN ${meta.table} m ON m.id = o.dimension_id AND m.company_id = o.company_id
       LEFT JOIN accounts a ON a.id = o.account_id AND a.company_id = o.company_id
      WHERE o.company_id = $1 AND o.dimension_type = $2${extra}
      ORDER BY m.name, a.code`,
    params,
  );
  let totalDebit = 0n;
  let totalCredit = 0n;
  const rows = r.rows.map((row) => {
    totalDebit += dec(row.debit);
    totalCredit += dec(row.credit);
    return openingJson(row);
  });
  return {
    dimension,
    rows,
    totals: {
      debit: fmt(totalDebit),
      credit: fmt(totalCredit),
      net: fmt(totalDebit - totalCredit),
    },
  };
}

export async function saveDimensionOpening(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    dimension?: string;
    dimensionId?: string;
    accountId?: string;
    debit?: string | number;
    credit?: string | number;
    asOfDate?: string;
  },
) {
  const dimension = requireDimension(body?.dimension);
  const dimensionId = typeof body?.dimensionId === "string" ? body.dimensionId.trim() : "";
  const accountId = typeof body?.accountId === "string" ? body.accountId.trim() : "";
  if (!dimensionId) throw new LedgerError("dimensionId required", 400);
  if (!accountId) throw new LedgerError("accountId required", 400);
  await assertDimensionExists(db, ctx.companyId, dimension, dimensionId);

  const acc = await db.query(`SELECT 1 FROM accounts WHERE id = $1 AND company_id = $2`, [
    accountId,
    ctx.companyId,
  ]);
  if (!acc.rows.length) throw new LedgerError("Account not found", 400);

  const debit = dec(body?.debit ?? "0");
  const credit = dec(body?.credit ?? "0");
  if (debit < 0n || credit < 0n) throw new LedgerError("Amount cannot be negative", 400);
  if (debit === 0n && credit === 0n) throw new LedgerError("debit or credit must be greater than 0", 400);

  const asOfDate = body?.asOfDate ?? new Date().toISOString().slice(0, 10);
  if (!isValidDateStr(asOfDate)) throw new LedgerError("Invalid asOfDate", 400);

  const existing = await db.query<{ id: string }>(
    `SELECT id FROM dimension_opening_balances
      WHERE company_id = $1 AND dimension_type = $2 AND dimension_id = $3 AND account_id = $4`,
    [ctx.companyId, dimension, dimensionId, accountId],
  );
  const id = existing.rows[0]?.id ?? randomUUID();
  if (existing.rows.length) {
    await db.query(
      `UPDATE dimension_opening_balances
          SET debit = $1, credit = $2, as_of_date = $3
        WHERE id = $4 AND company_id = $5`,
      [fmt(debit), fmt(credit), asOfDate, id, ctx.companyId],
    );
  } else {
    await db.query(
      `INSERT INTO dimension_opening_balances
         (id, company_id, dimension_type, dimension_id, account_id, debit, credit, as_of_date)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, ctx.companyId, dimension, dimensionId, accountId, fmt(debit), fmt(credit), asOfDate],
    );
  }
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "dimension_opening_balance",
    entityId: id,
    detail: { dimension, dimensionId, accountId, debit: fmt(debit), credit: fmt(credit), asOfDate },
  });
  const listed = await listDimensionOpenings(db, ctx.companyId, dimension, dimensionId);
  return listed.rows.find((r) => r.id === id) ?? null;
}

export async function deleteDimensionOpening(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const r = await db.query<{ id: string; dimension_type: string; dimension_id: string; account_id: string }>(
    `SELECT id, dimension_type, dimension_id, account_id FROM dimension_opening_balances
      WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  if (!r.rows.length) throw new LedgerError("Opening balance not found", 404);
  await db.query(`DELETE FROM dimension_opening_balances WHERE id = $1 AND company_id = $2`, [
    id,
    ctx.companyId,
  ]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "DELETE",
    entity: "dimension_opening_balance",
    entityId: id,
    detail: { dimension: r.rows[0].dimension_type, dimensionId: r.rows[0].dimension_id },
  });
  return { id, deleted: true };
}
