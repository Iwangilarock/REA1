import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber, postJournal } from "../ledger.js";
import {
  divAmount,
  getItemRow,
  getStockState,
  getWarehouseRow,
  insertItemMovement,
  mulAmount,
  resolveWarehouseId,
} from "./inventory.service.js";
import { itemAverage } from "./manufacturing.service.js";
import { isValidDateStr } from "./terms.js";

export interface Ctx {
  companyId: string;
  userId: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(v: unknown): v is string {
  return typeof v === "string" && UUID_RE.test(v);
}

async function requireItem(db: Queryable, companyId: string, id: string) {
  if (!isUuid(id)) throw new LedgerError("Item not found", 404);
  return getItemRow(db, companyId, id);
}

async function requireWarehouse(db: Queryable, companyId: string, id: string) {
  if (!isUuid(id)) throw new LedgerError("Warehouse not found", 404);
  return getWarehouseRow(db, companyId, id);
}

function dateOnly(v: string | Date | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function requireDate(v: unknown, label: string): string {
  if (v === undefined || v === null || v === "") throw new LedgerError(`${label} required`, 400);
  if (typeof v !== "string" || !isValidDateStr(v)) throw new LedgerError("Invalid date", 400);
  return v;
}

function positive(v: unknown, label: string): bigint {
  if (v === undefined || v === null || v === "") throw new LedgerError(`${label} required`, 400);
  const n = dec(v as string | number);
  if (n <= 0n) throw new LedgerError(`${label} must be greater than 0`, 400);
  return n;
}

function nonNegative(v: unknown, label: string): bigint {
  if (v === undefined || v === null || v === "") return 0n;
  const n = dec(v as string | number);
  if (n < 0n) throw new LedgerError(`${label} cannot be negative`, 400);
  return n;
}

// F26.4: safe arithmetic formula evaluator (angka, + - * /, kurung) → bigint skala 10000.
function evalFormula(exprRaw: string): bigint {
  const expr = exprRaw.replace(/\s+/g, "");
  if (!expr) throw new LedgerError("Empty formula", 400);
  const ONE = dec("1");
  let pos = 0;
  const peek = () => expr[pos];
  const parseFactor = (): bigint => {
    if (peek() === "(") {
      pos++;
      const v = parseExpr();
      if (peek() !== ")") throw new LedgerError("Invalid formula", 400);
      pos++;
      return v;
    }
    if (peek() === "-") {
      pos++;
      return -parseFactor();
    }
    const m = /^\d+(\.\d+)?/.exec(expr.slice(pos));
    if (!m) throw new LedgerError("Invalid formula", 400);
    pos += m[0].length;
    return dec(m[0]);
  };
  const parseTerm = (): bigint => {
    let v = parseFactor();
    while (peek() === "*" || peek() === "/") {
      const op = expr[pos++];
      const r = parseFactor();
      if (op === "*") {
        v = (v * r) / ONE;
      } else {
        if (r === 0n) throw new LedgerError("Division by zero in formula", 400);
        v = (v * ONE) / r;
      }
    }
    return v;
  };
  const parseExpr = (): bigint => {
    let v = parseTerm();
    while (peek() === "+" || peek() === "-") {
      const op = expr[pos++];
      const r = parseTerm();
      v = op === "+" ? v + r : v - r;
    }
    return v;
  };
  const out = parseExpr();
  if (pos !== expr.length) throw new LedgerError("Invalid formula", 400);
  if (out <= 0n) throw new LedgerError("Formula result must be greater than 0", 400);
  return out;
}

function formulaText(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (typeof v !== "string") throw new LedgerError("Invalid formula", 400);
  return v.trim();
}

async function accountIdByCode(db: Queryable, companyId: string, code: string): Promise<string> {
  const r = await db.query<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND code = $2`,
    [companyId, code],
  );
  if (!r.rows.length) throw new LedgerError(`Account code not found: ${code}`, 404);
  return r.rows[0].id;
}

async function requireAccount(db: Queryable, companyId: string, id: string): Promise<string> {
  if (!isUuid(id)) throw new LedgerError("Account not found", 404);
  const r = await db.query(`SELECT 1 FROM accounts WHERE id = $1 AND company_id = $2`, [id, companyId]);
  if (!r.rows.length) throw new LedgerError("Account not found", 404);
  return id;
}

// ------------------------------------------------------------ Projects

interface ContractorProjectRow {
  id: string;
  company_id: string;
  name: string;
  description: string;
  parent_id: string | null;
  contract_no: string;
  contact_name: string;
  manager_name: string;
  start_date: string | Date | null;
  end_date: string | Date | null;
  completion_pct: string;
  customer_name: string;
  address: string;
  is_active: boolean;
  created_at: string | Date;
  is_contractor: boolean;
  warehouse_id: string | null;
  contractor_account_id: string | null;
  contractor_status: string;
  rab_discount_pct: string;
  rab_tax_pct: string;
  rab_fee_pct: string;
  rab_status: string;
  rab_approved_at: string | Date | null;
  rab_approved_by: string | null;
}

const PROJECT_COLUMNS = `id, company_id, name, description, parent_id, contract_no, contact_name,
       manager_name, start_date, end_date, completion_pct, customer_name, address,
       is_active, created_at, is_contractor, warehouse_id, contractor_account_id, contractor_status,
       rab_discount_pct, rab_tax_pct, rab_fee_pct, rab_status, rab_approved_at, rab_approved_by`;

async function getProjectRow(db: Queryable, companyId: string, id: string): Promise<ContractorProjectRow> {
  if (!isUuid(id)) throw new LedgerError("Project not found", 404);
  const r = await db.query<ContractorProjectRow>(
    `SELECT ${PROJECT_COLUMNS} FROM projects WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Project not found", 404);
  return r.rows[0];
}

async function getContractorProject(db: Queryable, companyId: string, id: string): Promise<ContractorProjectRow> {
  const row = await getProjectRow(db, companyId, id);
  if (!row.is_contractor) throw new LedgerError("Project is not a contractor project", 400);
  return row;
}

async function computeProjectSummary(db: Queryable, companyId: string, projectId: string) {
  const rab = await db.query<{ cost: string; price: string }>(
    `SELECT COALESCE(SUM(total_cost),0) AS cost, COALESCE(SUM(total_price),0) AS price
       FROM contractor_rab_items WHERE company_id = $1 AND project_id = $2`,
    [companyId, projectId],
  );
  const mat = await db.query<{ total: string }>(
    `SELECT COALESCE(SUM(CASE WHEN type = 'USAGE' THEN total_cost ELSE -total_cost END),0) AS total
       FROM contractor_materials WHERE company_id = $1 AND project_id = $2`,
    [companyId, projectId],
  );
  const actual = await db.query<{ total: string }>(
    `SELECT COALESCE(SUM(jl.debit - jl.credit),0) AS total
       FROM journal_lines jl
       JOIN journals j ON j.id = jl.journal_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE jl.company_id = $1 AND jl.project_id = $2
        AND j.status = 'POSTED' AND j.source <> 'CLOSE'
        AND a.type = 'EXPENSE'`,
    [companyId, projectId],
  );
  return {
    rabCost: dec(rab.rows[0]?.cost ?? "0"),
    rabPrice: dec(rab.rows[0]?.price ?? "0"),
    materialCost: dec(mat.rows[0]?.total ?? "0"),
    actualCost: dec(actual.rows[0]?.total ?? "0"),
  };
}

function projectJson(row: ContractorProjectRow, summary: Awaited<ReturnType<typeof computeProjectSummary>>) {
  return {
    id: row.id,
    companyId: row.company_id,
    name: row.name,
    description: row.description,
    customerName: row.customer_name,
    contractNo: row.contract_no,
    contactName: row.contact_name,
    managerName: row.manager_name,
    startDate: dateOnly(row.start_date),
    endDate: dateOnly(row.end_date),
    address: row.address,
    warehouseId: row.warehouse_id,
    accountId: row.contractor_account_id,
    contractorStatus: row.contractor_status,
    progressPct: fmt(dec(row.completion_pct)),
    rabCost: fmt(summary.rabCost),
    rabPrice: fmt(summary.rabPrice),
    materialCost: fmt(summary.materialCost),
    actualCost: fmt(summary.actualCost),
    profitEstimate: fmt(summary.rabPrice - summary.materialCost),
    isContractor: Boolean(row.is_contractor),
    parentId: row.parent_id,
    isActive: Boolean(row.is_active),
    createdAt: row.created_at,
  };
}

async function validateProjectRefs(
  db: Queryable,
  companyId: string,
  body: { warehouseId?: string | null; accountId?: string | null },
): Promise<void> {
  if (body.warehouseId) await requireWarehouse(db, companyId, body.warehouseId);
  if (body.accountId) await requireAccount(db, companyId, body.accountId);
}

function validateDates(startDate: string | null, endDate: string | null): void {
  if (startDate && !isValidDateStr(startDate)) throw new LedgerError("Invalid startDate", 400);
  if (endDate && !isValidDateStr(endDate)) throw new LedgerError("Invalid endDate", 400);
  if (startDate && endDate && endDate < startDate) throw new LedgerError("endDate before startDate", 400);
}

export async function listContractorProjects(db: Queryable, companyId: string) {
  const r = await db.query<ContractorProjectRow>(
    `SELECT ${PROJECT_COLUMNS} FROM projects
      WHERE company_id = $1 AND is_contractor = true ORDER BY name`,
    [companyId],
  );
  const data = [];
  for (const row of r.rows) {
    const summary = await computeProjectSummary(db, companyId, row.id);
    data.push(projectJson(row, summary));
  }
  return { data };
}

export async function createContractorProject(
  db: Queryable,
  ctx: Ctx,
  body: {
    name?: string;
    description?: string;
    customerName?: string;
    contractNo?: string;
    contactName?: string;
    managerName?: string;
    startDate?: string | null;
    endDate?: string | null;
    address?: string;
    warehouseId?: string | null;
    accountId?: string | null;
    parentId?: string | null;
  },
) {
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name) throw new LedgerError("Project name required", 400);
  const dup = await db.query(`SELECT 1 FROM projects WHERE company_id = $1 AND name = $2`, [
    ctx.companyId,
    name,
  ]);
  if (dup.rows.length) throw new LedgerError("Project already exists", 409);
  const startDate = body?.startDate || null;
  const endDate = body?.endDate || null;
  validateDates(startDate, endDate);
  if (body?.parentId) await getProjectRow(db, ctx.companyId, body.parentId);
  await validateProjectRefs(db, ctx.companyId, { warehouseId: body?.warehouseId, accountId: body?.accountId });

  const id = randomUUID();
  await db.query(
    `INSERT INTO projects
       (id, company_id, name, description, parent_id, contract_no, contact_name,
        manager_name, start_date, end_date, completion_pct, customer_name, address,
        is_active, is_contractor, warehouse_id, contractor_account_id, contractor_status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0,$11,$12,true,true,$13,$14,'ACTIVE')`,
    [
      id,
      ctx.companyId,
      name,
      body?.description ?? "",
      body?.parentId ?? null,
      body?.contractNo ?? "",
      body?.contactName ?? "",
      body?.managerName ?? "",
      startDate,
      endDate,
      body?.customerName ?? "",
      body?.address ?? "",
      body?.warehouseId || null,
      body?.accountId || null,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "contractor_project",
    entityId: id,
    detail: { name },
  });
  const row = await getProjectRow(db, ctx.companyId, id);
  return projectJson(row, await computeProjectSummary(db, ctx.companyId, id));
}

export async function getContractorProjectDetail(db: Queryable, companyId: string, id: string) {
  const row = await getContractorProject(db, companyId, id);
  const summary = await computeProjectSummary(db, companyId, id);
  const rab = await getRab(db, companyId, id);
  return {
    ...projectJson(row, summary),
    rab,
    summary: {
      rabCost: fmt(summary.rabCost),
      rabPrice: fmt(summary.rabPrice),
      materialCost: fmt(summary.materialCost),
      actualCost: fmt(summary.actualCost),
      profitEstimate: fmt(summary.rabPrice - summary.materialCost),
      progressPct: rab.totals.progressPct,
    },
  };
}

export async function updateContractorProject(
  db: Queryable,
  ctx: Ctx,
  id: string,
  body: {
    name?: string;
    description?: string;
    customerName?: string;
    contractNo?: string;
    contactName?: string;
    managerName?: string;
    startDate?: string | null;
    endDate?: string | null;
    address?: string;
    warehouseId?: string | null;
    accountId?: string | null;
    parentId?: string | null;
    contractorStatus?: string;
    isContractor?: boolean;
  },
) {
  const cur = await getProjectRow(db, ctx.companyId, id);
  const name = body?.name === undefined ? cur.name : String(body.name ?? "").trim();
  if (!name) throw new LedgerError("Project name required", 400);
  if (name !== cur.name) {
    const dup = await db.query(
      `SELECT 1 FROM projects WHERE company_id = $1 AND name = $2 AND id <> $3`,
      [ctx.companyId, name, id],
    );
    if (dup.rows.length) throw new LedgerError("Project already exists", 409);
  }
  const startDate = body?.startDate === undefined ? dateOnly(cur.start_date) : body.startDate || null;
  const endDate = body?.endDate === undefined ? dateOnly(cur.end_date) : body.endDate || null;
  validateDates(startDate, endDate);
  const warehouseId = body?.warehouseId === undefined ? cur.warehouse_id : body.warehouseId || null;
  const accountId = body?.accountId === undefined ? cur.contractor_account_id : body.accountId || null;
  await validateProjectRefs(db, ctx.companyId, { warehouseId, accountId });
  if (body?.parentId !== undefined && body.parentId) {
    if (body.parentId === id) throw new LedgerError("Project cannot be its own parent", 400);
    await getProjectRow(db, ctx.companyId, body.parentId);
  }
  let contractorStatus = cur.contractor_status;
  if (body?.contractorStatus !== undefined) {
    if (body.contractorStatus !== "ACTIVE" && body.contractorStatus !== "DONE") {
      throw new LedgerError("Invalid contractor status", 400);
    }
    contractorStatus = body.contractorStatus;
  }
  const isContractor = body?.isContractor === undefined ? Boolean(cur.is_contractor) : Boolean(body.isContractor);
  const parentId = body?.parentId === undefined ? cur.parent_id : body.parentId || null;

  await db.query(
    `UPDATE projects
        SET name = $1, description = $2, parent_id = $3, contract_no = $4, contact_name = $5,
            manager_name = $6, start_date = $7, end_date = $8, customer_name = $9,
            address = $10, warehouse_id = $11, contractor_account_id = $12,
            contractor_status = $13, is_contractor = $14
      WHERE id = $15 AND company_id = $16`,
    [
      name,
      body?.description === undefined ? cur.description : String(body.description),
      parentId,
      body?.contractNo === undefined ? cur.contract_no : String(body.contractNo),
      body?.contactName === undefined ? cur.contact_name : String(body.contactName),
      body?.managerName === undefined ? cur.manager_name : String(body.managerName),
      startDate,
      endDate,
      body?.customerName === undefined ? cur.customer_name : String(body.customerName),
      body?.address === undefined ? cur.address : String(body.address),
      warehouseId,
      accountId,
      contractorStatus,
      isContractor,
      id,
      ctx.companyId,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "contractor_project",
    entityId: id,
    detail: { name, contractorStatus, isContractor },
  });
  const row = await getProjectRow(db, ctx.companyId, id);
  return projectJson(row, await computeProjectSummary(db, ctx.companyId, id));
}

export async function deleteContractorProject(db: Queryable, ctx: Ctx, id: string) {
  await getProjectRow(db, ctx.companyId, id);
  const used = await db.query(
    `SELECT 1 FROM (
       SELECT 1 FROM contractor_rab_groups WHERE company_id = $1 AND project_id = $2
       UNION ALL SELECT 1 FROM contractor_rab_items WHERE company_id = $1 AND project_id = $2
       UNION ALL SELECT 1 FROM contractor_materials WHERE company_id = $1 AND project_id = $2
       UNION ALL SELECT 1 FROM contractor_surveys WHERE company_id = $1 AND project_id = $2
       UNION ALL SELECT 1 FROM contractor_allocations WHERE company_id = $1 AND project_id = $2
       UNION ALL SELECT 1 FROM contractor_closings WHERE company_id = $1 AND project_id = $2
     ) t LIMIT 1`,
    [ctx.companyId, id],
  );
  if (used.rows.length) throw new LedgerError("Project has contractor transactions", 409);
  await db.query(`DELETE FROM projects WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "DELETE",
    entity: "contractor_project",
    entityId: id,
    detail: {},
  });
  return { deleted: true };
}

// ------------------------------------------------------------ RAB

interface RabItemRow {
  id: string;
  company_id: string;
  project_id: string;
  group_id: string | null;
  name: string;
  description: string;
  unit: string;
  volume: string;
  unit_cost: string;
  total_cost: string;
  unit_price: string;
  total_price: string;
  formula: string;
  material_cost: string;
  labor_cost: string;
  overhead_cost: string;
  billable: boolean;
  billing_type: string;
  third_party: string;
  progress_pct: string;
  sort_order: number;
  created_at: string | Date;
}

function rabItemJson(r: RabItemRow) {
  return {
    id: r.id,
    projectId: r.project_id,
    groupId: r.group_id,
    name: r.name,
    description: r.description,
    unit: r.unit,
    volume: fmt(dec(r.volume)),
    unitCost: fmt(dec(r.unit_cost)),
    totalCost: fmt(dec(r.total_cost)),
    unitPrice: fmt(dec(r.unit_price)),
    totalPrice: fmt(dec(r.total_price)),
    formula: r.formula ?? "",
    materialCost: fmt(dec(r.material_cost ?? "0")),
    laborCost: fmt(dec(r.labor_cost ?? "0")),
    overheadCost: fmt(dec(r.overhead_cost ?? "0")),
    billable: Boolean(r.billable),
    billingType: r.billing_type,
    thirdParty: r.third_party,
    progressPct: fmt(dec(r.progress_pct)),
    sortOrder: Number(r.sort_order ?? 0),
    createdAt: r.created_at,
  };
}

const RAB_ITEM_COLUMNS = `id, company_id, project_id, group_id, name, description, unit, volume,
       unit_cost, total_cost, unit_price, total_price, formula, material_cost, labor_cost, overhead_cost,
       billable, billing_type, third_party, progress_pct, sort_order, created_at`;

async function getRabItemRow(db: Queryable, companyId: string, id: string): Promise<RabItemRow> {
  if (!isUuid(id)) throw new LedgerError("RAB item not found", 404);
  const r = await db.query<RabItemRow>(
    `SELECT ${RAB_ITEM_COLUMNS} FROM contractor_rab_items WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("RAB item not found", 404);
  return r.rows[0];
}

function weightedProgress(items: { progress_pct: string; total_price: string; total_cost: string }[]): bigint {
  if (!items.length) return 0n;
  const sumWeight = (key: "total_price" | "total_cost") =>
    items.reduce((acc, i) => acc + dec(i[key]), 0n);
  let weightKey: "total_price" | "total_cost" = "total_price";
  if (sumWeight("total_price") === 0n) {
    if (sumWeight("total_cost") === 0n) {
      const sum = items.reduce((acc, i) => acc + dec(i.progress_pct), 0n);
      return sum / BigInt(items.length);
    }
    weightKey = "total_cost";
  }
  let num = 0n;
  let den = 0n;
  for (const i of items) {
    const w = dec(i[weightKey]);
    num += w * dec(i.progress_pct);
    den += w;
  }
  return den === 0n ? 0n : num / den;
}

async function computeRabProgress(db: Queryable, companyId: string, projectId: string): Promise<bigint> {
  const r = await db.query<{ progress_pct: string; total_price: string; total_cost: string }>(
    `SELECT progress_pct, total_price, total_cost FROM contractor_rab_items
      WHERE company_id = $1 AND project_id = $2`,
    [companyId, projectId],
  );
  return weightedProgress(r.rows);
}

// ------------------------------------------------------------ F176 RAB adjustments & approval

const RAB_STATUSES = ["DRAFT", "SUBMITTED", "APPROVED", "REJECTED"];
const RAB_TRANSITIONS: Record<string, string[]> = {
  DRAFT: ["SUBMITTED"],
  SUBMITTED: ["APPROVED", "REJECTED", "DRAFT"],
  REJECTED: ["DRAFT", "SUBMITTED"],
  APPROVED: ["DRAFT"],
};

function pctValue(v: unknown, label: string): bigint {
  if (v === undefined || v === null || v === "") return 0n;
  const n = dec(v as string | number);
  if (n < 0n || n > 1000000n) throw new LedgerError(`Invalid ${label}`, 400);
  return n;
}

function rabAdjustments(project: ContractorProjectRow, subtotal: bigint) {
  const discountPct = dec(project.rab_discount_pct ?? "0");
  const taxPct = dec(project.rab_tax_pct ?? "0");
  const feePct = dec(project.rab_fee_pct ?? "0");
  const discountAmount = (subtotal * discountPct) / 1000000n;
  const netSubtotal = subtotal - discountAmount;
  const feeAmount = (netSubtotal * feePct) / 1000000n;
  const dpp = netSubtotal + feeAmount;
  const taxAmount = (dpp * taxPct) / 1000000n;
  const grandTotal = dpp + taxAmount;
  return {
    discountPct: fmt(discountPct),
    taxPct: fmt(taxPct),
    contractorFeePct: fmt(feePct),
    discountAmount: fmt(discountAmount),
    netSubtotal: fmt(netSubtotal),
    contractorFeeAmount: fmt(feeAmount),
    dpp: fmt(dpp),
    taxAmount: fmt(taxAmount),
    grandTotal: fmt(grandTotal),
  };
}

async function assertRabEditable(db: Queryable, companyId: string, projectId: string): Promise<void> {
  const project = await getContractorProject(db, companyId, projectId);
  if (project.rab_status === "APPROVED") {
    throw new LedgerError("RAB is approved; reset status to DRAFT to edit", 409);
  }
}

export async function updateRabSettings(
  db: Queryable,
  ctx: Ctx,
  projectId: string,
  body: { discountPct?: string | number; taxPct?: string | number; contractorFeePct?: string | number },
) {
  const project = await getContractorProject(db, ctx.companyId, projectId);
  if (project.rab_status === "APPROVED") {
    throw new LedgerError("RAB is approved; reset status to DRAFT to edit", 409);
  }
  const discountPct = body?.discountPct === undefined ? dec(project.rab_discount_pct) : pctValue(body.discountPct, "discount percentage");
  const taxPct = body?.taxPct === undefined ? dec(project.rab_tax_pct) : pctValue(body.taxPct, "tax percentage");
  const feePct = body?.contractorFeePct === undefined ? dec(project.rab_fee_pct) : pctValue(body.contractorFeePct, "contractor fee percentage");
  await db.query(
    `UPDATE projects SET rab_discount_pct = $1, rab_tax_pct = $2, rab_fee_pct = $3
      WHERE id = $4 AND company_id = $5`,
    [fmt(discountPct), fmt(taxPct), fmt(feePct), projectId, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "contractor_rab_settings",
    entityId: projectId,
    detail: { discountPct: fmt(discountPct), taxPct: fmt(taxPct), contractorFeePct: fmt(feePct) },
  });
  return getRab(db, ctx.companyId, projectId);
}

export async function setRabStatus(
  db: Queryable,
  ctx: Ctx,
  projectId: string,
  body: { status?: string },
) {
  const project = await getContractorProject(db, ctx.companyId, projectId);
  const next = String(body?.status ?? "").toUpperCase();
  if (!RAB_STATUSES.includes(next)) throw new LedgerError("Invalid RAB status", 400);
  if (next === project.rab_status) throw new LedgerError(`RAB status is already ${next}`, 409);
  if (!(RAB_TRANSITIONS[project.rab_status] ?? []).includes(next)) {
    throw new LedgerError(`Invalid RAB status transition ${project.rab_status} -> ${next}`, 409);
  }
  const approved = next === "APPROVED";
  await db.query(
    `UPDATE projects
        SET rab_status = $1,
            rab_approved_at = ${approved ? "now()" : "NULL"},
            rab_approved_by = ${approved ? "$4" : "NULL"}
      WHERE id = $2 AND company_id = $3`,
    approved ? [next, projectId, ctx.companyId, ctx.userId] : [next, projectId, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "contractor_rab_status",
    entityId: projectId,
    detail: { from: project.rab_status, to: next },
  });
  return getRab(db, ctx.companyId, projectId);
}

export async function getRab(db: Queryable, companyId: string, projectId: string) {
  const project = await getContractorProject(db, companyId, projectId);
  const groups = await db.query<{
    id: string; code: string; name: string; description: string; sort_order: number;
  }>(
    `SELECT id, code, name, description, sort_order FROM contractor_rab_groups
      WHERE company_id = $1 AND project_id = $2 ORDER BY sort_order, name`,
    [companyId, projectId],
  );
  const items = await db.query<RabItemRow>(
    `SELECT ${RAB_ITEM_COLUMNS} FROM contractor_rab_items
      WHERE company_id = $1 AND project_id = $2 ORDER BY sort_order, name`,
    [companyId, projectId],
  );
  const itemJsonList = items.rows.map(rabItemJson);
  let totalCost = 0n;
  let totalPrice = 0n;
  for (const i of items.rows) {
    totalCost += dec(i.total_cost);
    totalPrice += dec(i.total_price);
  }
  return {
    projectId,
    groups: groups.rows.map((g) => ({
      id: g.id,
      code: g.code,
      name: g.name,
      description: g.description,
      sortOrder: Number(g.sort_order ?? 0),
      items: itemJsonList.filter((i) => i.groupId === g.id),
    })),
    ungrouped: itemJsonList.filter((i) => !i.groupId),
    totals: {
      totalCost: fmt(totalCost),
      totalPrice: fmt(totalPrice),
      progressPct: fmt(weightedProgress(items.rows)),
    },
    adjustments: rabAdjustments(project, totalPrice),
    status: project.rab_status,
    approvedAt: project.rab_approved_at,
    approvedBy: project.rab_approved_by,
  };
}

async function getRabGroupRow(db: Queryable, companyId: string, id: string) {
  if (!isUuid(id)) throw new LedgerError("RAB group not found", 404);
  const r = await db.query<{
    id: string; company_id: string; project_id: string; code: string; name: string;
    description: string; sort_order: number; created_at: string | Date;
  }>(
    `SELECT id, company_id, project_id, code, name, description, sort_order, created_at
       FROM contractor_rab_groups WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("RAB group not found", 404);
  const row = r.rows[0];
  return {
    id: row.id,
    projectId: row.project_id,
    code: row.code,
    name: row.name,
    description: row.description,
    sortOrder: Number(row.sort_order ?? 0),
    createdAt: row.created_at,
  };
}

export async function createRabGroup(
  db: Queryable,
  ctx: Ctx,
  projectId: string,
  body: { code?: string; name?: string; description?: string; sortOrder?: number | string },
) {
  await assertRabEditable(db, ctx.companyId, projectId);
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name) throw new LedgerError("Group name required", 400);
  const id = randomUUID();
  await db.query(
    `INSERT INTO contractor_rab_groups (id, company_id, project_id, code, name, description, sort_order)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [
      id,
      ctx.companyId,
      projectId,
      body?.code ?? "",
      name,
      body?.description ?? "",
      Number(body?.sortOrder ?? 0) || 0,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "contractor_rab_group",
    entityId: id,
    detail: { projectId, name },
  });
  return getRabGroupRow(db, ctx.companyId, id);
}

export async function updateRabGroup(
  db: Queryable,
  ctx: Ctx,
  id: string,
  body: { code?: string; name?: string; description?: string; sortOrder?: number | string },
) {
  const cur = await getRabGroupRow(db, ctx.companyId, id);
  await assertRabEditable(db, ctx.companyId, cur.projectId);
  const name = body?.name === undefined ? cur.name : String(body.name ?? "").trim();
  if (!name) throw new LedgerError("Group name required", 400);
  await db.query(
    `UPDATE contractor_rab_groups
        SET code = $1, name = $2, description = $3, sort_order = $4
      WHERE id = $5 AND company_id = $6`,
    [
      body?.code === undefined ? cur.code : String(body.code ?? ""),
      name,
      body?.description === undefined ? cur.description : String(body.description ?? ""),
      body?.sortOrder === undefined ? cur.sortOrder : Number(body.sortOrder) || 0,
      id,
      ctx.companyId,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "contractor_rab_group",
    entityId: id,
    detail: { name },
  });
  return getRabGroupRow(db, ctx.companyId, id);
}

export async function deleteRabGroup(db: Queryable, ctx: Ctx, id: string) {
  const cur = await getRabGroupRow(db, ctx.companyId, id);
  await assertRabEditable(db, ctx.companyId, cur.projectId);
  const items = await db.query(
    `SELECT 1 FROM contractor_rab_items WHERE company_id = $1 AND group_id = $2 LIMIT 1`,
    [ctx.companyId, id],
  );
  if (items.rows.length) throw new LedgerError("RAB group has items", 409);
  await db.query(`DELETE FROM contractor_rab_groups WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "DELETE",
    entity: "contractor_rab_group",
    entityId: id,
    detail: {},
  });
  return { deleted: true };
}

export async function createRabItem(
  db: Queryable,
  ctx: Ctx,
  projectId: string,
  body: {
    groupId?: string | null;
    name?: string;
    description?: string;
    unit?: string;
    volume?: string | number;
    unitCost?: string | number;
    unitPrice?: string | number;
    formula?: string;
    materialCost?: string | number;
    laborCost?: string | number;
    overheadCost?: string | number;
    billable?: boolean;
    billingType?: string;
    thirdParty?: string;
    sortOrder?: number | string;
  },
) {
  await assertRabEditable(db, ctx.companyId, projectId);
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  if (!name) throw new LedgerError("Item name required", 400);
  const formula = formulaText(body?.formula);
  const volume = formula ? evalFormula(formula) : positive(body?.volume, "volume");
  const materialCost = nonNegative(body?.materialCost, "materialCost");
  const laborCost = nonNegative(body?.laborCost, "laborCost");
  const overheadCost = nonNegative(body?.overheadCost, "overheadCost");
  const hasCostParts =
    body?.materialCost !== undefined || body?.laborCost !== undefined || body?.overheadCost !== undefined;
  const unitCost = hasCostParts ? materialCost + laborCost + overheadCost : nonNegative(body?.unitCost, "unitCost");
  const unitPrice = nonNegative(body?.unitPrice, "unitPrice");
  let groupId: string | null = null;
  if (body?.groupId) {
    if (!isUuid(body.groupId)) throw new LedgerError("RAB group not found in project", 404);
    const g = await db.query(
      `SELECT 1 FROM contractor_rab_groups WHERE id = $1 AND company_id = $2 AND project_id = $3`,
      [body.groupId, ctx.companyId, projectId],
    );
    if (!g.rows.length) throw new LedgerError("RAB group not found in project", 404);
    groupId = body.groupId;
  }
  const totalCost = mulAmount(volume, unitCost);
  const totalPrice = mulAmount(volume, unitPrice);
  const id = randomUUID();
  await db.query(
    `INSERT INTO contractor_rab_items
       (id, company_id, project_id, group_id, name, description, unit, volume, unit_cost,
        total_cost, unit_price, total_price, formula, material_cost, labor_cost, overhead_cost,
        billable, billing_type, third_party, progress_pct, sort_order)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,0,$20)`,
    [
      id,
      ctx.companyId,
      projectId,
      groupId,
      name,
      body?.description ?? "",
      body?.unit ?? "",
      fmt(volume),
      fmt(unitCost),
      fmt(totalCost),
      fmt(unitPrice),
      fmt(totalPrice),
      formula,
      fmt(materialCost),
      fmt(laborCost),
      fmt(overheadCost),
      body?.billable === false ? false : true,
      body?.billingType ?? "JASA",
      body?.thirdParty ?? "",
      Number(body?.sortOrder ?? 0) || 0,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "contractor_rab_item",
    entityId: id,
    detail: { projectId, name, totalCost: fmt(totalCost), totalPrice: fmt(totalPrice) },
  });
  return rabItemJson(await getRabItemRow(db, ctx.companyId, id));
}

export async function updateRabItem(
  db: Queryable,
  ctx: Ctx,
  id: string,
  body: {
    groupId?: string | null;
    name?: string;
    description?: string;
    unit?: string;
    volume?: string | number;
    unitCost?: string | number;
    unitPrice?: string | number;
    formula?: string;
    materialCost?: string | number;
    laborCost?: string | number;
    overheadCost?: string | number;
    billable?: boolean;
    billingType?: string;
    thirdParty?: string;
    sortOrder?: number | string;
  },
) {
  const cur = await getRabItemRow(db, ctx.companyId, id);
  await assertRabEditable(db, ctx.companyId, cur.project_id);
  const name = body?.name === undefined ? cur.name : String(body.name ?? "").trim();
  if (!name) throw new LedgerError("Item name required", 400);
  const formula = body?.formula === undefined ? cur.formula : formulaText(body.formula);
  let volume = body?.volume === undefined ? dec(cur.volume) : positive(body.volume, "volume");
  if (body?.formula !== undefined && formula) volume = evalFormula(formula);
  const hasCostParts =
    body?.materialCost !== undefined || body?.laborCost !== undefined || body?.overheadCost !== undefined;
  const materialCost = body?.materialCost === undefined ? dec(cur.material_cost ?? "0") : nonNegative(body.materialCost, "materialCost");
  const laborCost = body?.laborCost === undefined ? dec(cur.labor_cost ?? "0") : nonNegative(body.laborCost, "laborCost");
  const overheadCost = body?.overheadCost === undefined ? dec(cur.overhead_cost ?? "0") : nonNegative(body.overheadCost, "overheadCost");
  let unitCost = body?.unitCost === undefined ? dec(cur.unit_cost) : nonNegative(body.unitCost, "unitCost");
  if (hasCostParts) unitCost = materialCost + laborCost + overheadCost;
  const unitPrice = body?.unitPrice === undefined ? dec(cur.unit_price) : nonNegative(body.unitPrice, "unitPrice");
  let groupId = cur.group_id;
  if (body?.groupId !== undefined) {
    if (body.groupId) {
      if (!isUuid(body.groupId)) throw new LedgerError("RAB group not found in project", 404);
      const g = await db.query(
        `SELECT 1 FROM contractor_rab_groups WHERE id = $1 AND company_id = $2 AND project_id = $3`,
        [body.groupId, ctx.companyId, cur.project_id],
      );
      if (!g.rows.length) throw new LedgerError("RAB group not found in project", 404);
      groupId = body.groupId;
    } else {
      groupId = null;
    }
  }
  const totalCost = mulAmount(volume, unitCost);
  const totalPrice = mulAmount(volume, unitPrice);
  await db.query(
    `UPDATE contractor_rab_items
        SET group_id = $1, name = $2, description = $3, unit = $4, volume = $5,
            unit_cost = $6, total_cost = $7, unit_price = $8, total_price = $9,
            billable = $10, billing_type = $11, third_party = $12, sort_order = $13,
            formula = $16, material_cost = $17, labor_cost = $18, overhead_cost = $19
      WHERE id = $14 AND company_id = $15`,
    [
      groupId,
      name,
      body?.description === undefined ? cur.description : String(body.description ?? ""),
      body?.unit === undefined ? cur.unit : String(body.unit ?? ""),
      fmt(volume),
      fmt(unitCost),
      fmt(totalCost),
      fmt(unitPrice),
      fmt(totalPrice),
      body?.billable === undefined ? Boolean(cur.billable) : Boolean(body.billable),
      body?.billingType === undefined ? cur.billing_type : String(body.billingType ?? "JASA"),
      body?.thirdParty === undefined ? cur.third_party : String(body.thirdParty ?? ""),
      body?.sortOrder === undefined ? Number(cur.sort_order ?? 0) : Number(body.sortOrder) || 0,
      id,
      ctx.companyId,
      formula,
      fmt(materialCost),
      fmt(laborCost),
      fmt(overheadCost),
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "contractor_rab_item",
    entityId: id,
    detail: { name, totalCost: fmt(totalCost), totalPrice: fmt(totalPrice) },
  });
  return rabItemJson(await getRabItemRow(db, ctx.companyId, id));
}

export async function deleteRabItem(db: Queryable, ctx: Ctx, id: string) {
  const cur = await getRabItemRow(db, ctx.companyId, id);
  await assertRabEditable(db, ctx.companyId, cur.project_id);
  const surveys = await db.query(
    `SELECT 1 FROM contractor_survey_lines WHERE company_id = $1 AND rab_item_id = $2 LIMIT 1`,
    [ctx.companyId, id],
  );
  if (surveys.rows.length) throw new LedgerError("RAB item has survey records", 409);
  await db.query(`DELETE FROM contractor_rab_items WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "DELETE",
    entity: "contractor_rab_item",
    entityId: id,
    detail: { projectId: cur.project_id },
  });
  return { deleted: true };
}

// ------------------------------------------------------------ Allocations

async function projectItemUsedQty(db: Queryable, companyId: string, projectId: string, itemId: string): Promise<bigint> {
  const r = await db.query<{ qty: string }>(
    `SELECT COALESCE(SUM(CASE WHEN m.type = 'USAGE' THEN l.qty ELSE -l.qty END),0) AS qty
       FROM contractor_material_lines l
       JOIN contractor_materials m ON m.id = l.material_id
      WHERE l.company_id = $1 AND m.project_id = $2 AND l.item_id = $3`,
    [companyId, projectId, itemId],
  );
  return dec(r.rows[0]?.qty ?? "0");
}

interface AllocationRow {
  id: string;
  company_id: string;
  project_id: string;
  item_id: string;
  warehouse_id: string | null;
  qty: string;
  note: string;
  created_at: string | Date;
}

async function getAllocationRow(db: Queryable, companyId: string, id: string): Promise<AllocationRow> {
  if (!isUuid(id)) throw new LedgerError("Allocation not found", 404);
  const r = await db.query<AllocationRow>(
    `SELECT id, company_id, project_id, item_id, warehouse_id, qty, note, created_at
       FROM contractor_allocations WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Allocation not found", 404);
  return r.rows[0];
}

async function allocationJson(db: Queryable, row: AllocationRow) {
  const item = await requireItem(db, row.company_id, row.item_id);
  let warehouseName: string | null = null;
  if (row.warehouse_id) {
    const w = await db.query<{ name: string }>(
      `SELECT name FROM warehouses WHERE id = $1 AND company_id = $2`,
      [row.warehouse_id, row.company_id],
    );
    warehouseName = w.rows[0]?.name ?? null;
  }
  const qty = dec(row.qty);
  const usedQty = await projectItemUsedQty(db, row.company_id, row.project_id, row.item_id);
  return {
    id: row.id,
    projectId: row.project_id,
    itemId: row.item_id,
    itemCode: item.code,
    itemName: item.name,
    warehouseId: row.warehouse_id,
    warehouseName,
    qty: fmt(qty),
    usedQty: fmt(usedQty),
    remainingQty: fmt(qty - usedQty),
    note: row.note,
    createdAt: row.created_at,
  };
}

export async function listAllocations(db: Queryable, companyId: string, projectId: string) {
  await getContractorProject(db, companyId, projectId);
  const r = await db.query<AllocationRow>(
    `SELECT id, company_id, project_id, item_id, warehouse_id, qty, note, created_at
       FROM contractor_allocations WHERE company_id = $1 AND project_id = $2
      ORDER BY created_at, id`,
    [companyId, projectId],
  );
  const data = [];
  for (const row of r.rows) data.push(await allocationJson(db, row));
  return { data };
}

export async function createAllocation(
  db: Queryable,
  ctx: Ctx,
  projectId: string,
  body: { itemId?: string; warehouseId?: string | null; qty?: string | number; note?: string },
) {
  await getContractorProject(db, ctx.companyId, projectId);
  if (!body?.itemId) throw new LedgerError("itemId required", 400);
  const item = await requireItem(db, ctx.companyId, body.itemId);
  if (body.warehouseId) await requireWarehouse(db, ctx.companyId, body.warehouseId);
  const qty = positive(body.qty, "qty");
  const id = randomUUID();
  await db.query(
    `INSERT INTO contractor_allocations (id, company_id, project_id, item_id, warehouse_id, qty, note)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [id, ctx.companyId, projectId, item.id, body.warehouseId || null, fmt(qty), body.note ?? ""],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "contractor_allocation",
    entityId: id,
    detail: { projectId, itemId: item.id, qty: fmt(qty) },
  });
  return allocationJson(db, await getAllocationRow(db, ctx.companyId, id));
}

export async function deleteAllocation(db: Queryable, ctx: Ctx, id: string) {
  const row = await getAllocationRow(db, ctx.companyId, id);
  const used = await projectItemUsedQty(db, ctx.companyId, row.project_id, row.item_id);
  if (used > 0n) throw new LedgerError("Allocation already used", 409);
  await db.query(`DELETE FROM contractor_allocations WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "DELETE",
    entity: "contractor_allocation",
    entityId: id,
    detail: {},
  });
  return { deleted: true };
}

// ------------------------------------------------------------ Materials

interface MaterialRow {
  id: string;
  company_id: string;
  project_id: string;
  number: string;
  date: string | Date;
  type: string;
  warehouse_id: string;
  memo: string;
  total_cost: string;
  journal_id: string | null;
  created_by: string | null;
  created_at: string | Date;
}

const MATERIAL_COLUMNS = `id, company_id, project_id, number, date, type, warehouse_id,
       memo, total_cost, journal_id, created_by, created_at`;

async function getMaterialRow(db: Queryable, companyId: string, id: string): Promise<MaterialRow> {
  if (!isUuid(id)) throw new LedgerError("Material record not found", 404);
  const r = await db.query<MaterialRow>(
    `SELECT ${MATERIAL_COLUMNS} FROM contractor_materials WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Material record not found", 404);
  return r.rows[0];
}

async function materialLines(db: Queryable, companyId: string, materialId: string) {
  const r = await db.query<{
    id: string; item_id: string; item_code: string; item_name: string; rab_item_id: string | null;
    description: string; qty: string; unit_cost: string; total_cost: string;
  }>(
    `SELECT l.id, l.item_id, i.code AS item_code, i.name AS item_name, l.rab_item_id,
            l.description, l.qty, l.unit_cost, l.total_cost
       FROM contractor_material_lines l
       JOIN items i ON i.id = l.item_id
      WHERE l.material_id = $1 AND l.company_id = $2
      ORDER BY i.code, l.id`,
    [materialId, companyId],
  );
  return r.rows.map((l) => ({
    id: l.id,
    itemId: l.item_id,
    itemCode: l.item_code,
    itemName: l.item_name,
    rabItemId: l.rab_item_id,
    description: l.description,
    qty: fmt(dec(l.qty)),
    unitCost: fmt(dec(l.unit_cost)),
    totalCost: fmt(dec(l.total_cost)),
  }));
}

async function materialJson(db: Queryable, companyId: string, row: MaterialRow) {
  const wh = await db.query<{ name: string }>(
    `SELECT name FROM warehouses WHERE id = $1 AND company_id = $2`,
    [row.warehouse_id, companyId],
  );
  return {
    id: row.id,
    number: row.number,
    projectId: row.project_id,
    date: dateOnly(row.date),
    type: row.type,
    warehouseId: row.warehouse_id,
    warehouseName: wh.rows[0]?.name ?? null,
    memo: row.memo,
    totalCost: fmt(dec(row.total_cost)),
    journalId: row.journal_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
    lines: await materialLines(db, companyId, row.id),
  };
}

export async function createContractorMaterial(
  db: Queryable,
  ctx: Ctx,
  projectId: string,
  body: {
    date?: string;
    type?: string;
    warehouseId?: string;
    memo?: string;
    lines?: {
      itemId?: string;
      qty?: string | number;
      unitCost?: string | number;
      rabItemId?: string | null;
      description?: string;
    }[];
  },
) {
  const project = await getContractorProject(db, ctx.companyId, projectId);
  const date = requireDate(body?.date, "date");
  if (body?.type !== "USAGE" && body?.type !== "RETURN") throw new LedgerError("Invalid type", 400);
  if (!body?.warehouseId) throw new LedgerError("warehouseId required", 400);
  const warehouse = await requireWarehouse(db, ctx.companyId, body.warehouseId);
  if (!Array.isArray(body.lines) || body.lines.length === 0) throw new LedgerError("lines required", 400);

  const stockCache = new Map<string, bigint>();
  const pendingUsage = new Map<string, bigint>();
  const prepared: {
    itemId: string;
    itemCode: string;
    rabItemId: string | null;
    description: string;
    qty: bigint;
    unitCost: bigint;
    totalCost: bigint;
  }[] = [];

  for (const l of body.lines) {
    if (!l?.itemId) throw new LedgerError("itemId required per line", 400);
    const qty = positive(l.qty, "qty");
    const item = await requireItem(db, ctx.companyId, l.itemId);
    let rabItemId: string | null = null;
    if (l.rabItemId) {
      if (!isUuid(l.rabItemId)) throw new LedgerError("RAB item not found", 404);
      const rab = await db.query(
        `SELECT 1 FROM contractor_rab_items WHERE id = $1 AND company_id = $2 AND project_id = $3`,
        [l.rabItemId, ctx.companyId, projectId],
      );
      if (!rab.rows.length) throw new LedgerError("RAB item not found", 404);
      rabItemId = l.rabItemId;
    }
    if (body.type === "USAGE") {
      let available = stockCache.get(item.id);
      if (available === undefined) {
        available = (await getStockState(db, ctx.companyId, item.id, warehouse.id)).qty;
      }
      if (qty > available) throw new LedgerError(`Insufficient stock for ${item.code}`, 409);
      stockCache.set(item.id, available - qty);

      const alloc = await db.query<{ n: number; qty: string }>(
        `SELECT count(*)::int AS n, COALESCE(SUM(qty),0) AS qty
           FROM contractor_allocations
          WHERE company_id = $1 AND project_id = $2 AND item_id = $3`,
        [ctx.companyId, projectId, item.id],
      );
      if ((alloc.rows[0]?.n ?? 0) > 0) {
        const allocated = dec(alloc.rows[0].qty);
        const used = await projectItemUsedQty(db, ctx.companyId, projectId, item.id);
        const pending = pendingUsage.get(item.id) ?? 0n;
        if (used + pending + qty > allocated) {
          throw new LedgerError("Material usage exceeds project allocation", 409);
        }
      }
      pendingUsage.set(item.id, (pendingUsage.get(item.id) ?? 0n) + qty);
    }

    let unitCost: bigint;
    if (l.unitCost !== undefined && l.unitCost !== null && l.unitCost !== "") {
      const uc = dec(l.unitCost);
      if (uc < 0n) throw new LedgerError("unitCost cannot be negative", 400);
      unitCost = uc > 0n ? uc : await itemAverage(db, ctx.companyId, item.id);
    } else {
      unitCost = await itemAverage(db, ctx.companyId, item.id);
    }
    prepared.push({
      itemId: item.id,
      itemCode: item.code,
      rabItemId,
      description: l.description ?? "",
      qty,
      unitCost,
      totalCost: mulAmount(qty, unitCost),
    });
  }

  const totalCost = prepared.reduce((acc, l) => acc + l.totalCost, 0n);
  const number = await nextNumber(db, ctx.companyId, "CPM", "contractor_materials", undefined, ctx.userId);
  const id = randomUUID();
  await db.query(
    `INSERT INTO contractor_materials
       (id, company_id, project_id, number, date, type, warehouse_id, memo, total_cost, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [id, ctx.companyId, projectId, number, date, body.type, warehouse.id, body.memo ?? "", fmt(totalCost), ctx.userId],
  );
  for (const l of prepared) {
    await db.query(
      `INSERT INTO contractor_material_lines
         (id, company_id, material_id, item_id, rab_item_id, description, qty, unit_cost, total_cost)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [randomUUID(), ctx.companyId, id, l.itemId, l.rabItemId, l.description, fmt(l.qty), fmt(l.unitCost), fmt(l.totalCost)],
    );
  }

  let journalId: string | null = null;
  if (totalCost > 0n) {
    const expenseAccount = project.contractor_account_id
      ? project.contractor_account_id
      : await accountIdByCode(db, ctx.companyId, "5100");
    const inventoryAccount = await accountIdByCode(db, ctx.companyId, "1300");
    const journal = await postJournal(db, {
      companyId: ctx.companyId,
      date,
      memo: body.memo && body.memo.trim() ? body.memo : `Bahan proyek ${number}`,
      source: number,
      userId: ctx.userId,
      lines:
        body.type === "USAGE"
          ? [
              { accountId: expenseAccount, debit: fmt(totalCost), projectId },
              { accountId: inventoryAccount, credit: fmt(totalCost), projectId },
            ]
          : [
              { accountId: inventoryAccount, debit: fmt(totalCost), projectId },
              { accountId: expenseAccount, credit: fmt(totalCost), projectId },
            ],
    });
    journalId = journal.id;
    await db.query(`UPDATE contractor_materials SET journal_id = $1 WHERE id = $2 AND company_id = $3`, [
      journalId,
      id,
      ctx.companyId,
    ]);
  }

  for (const l of prepared) {
    await insertItemMovement(db, {
      companyId: ctx.companyId,
      itemId: l.itemId,
      warehouseId: warehouse.id,
      type: body.type === "USAGE" ? "OUT" : "IN",
      date,
      qty: l.qty,
      unitCost: l.unitCost,
      amount: l.totalCost,
      refType: body.type === "USAGE" ? "CMU" : "CMR",
      refId: id,
      journalId,
      memo: number,
    });
  }

  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "contractor_material",
    entityId: id,
    detail: { number, projectId, type: body.type, totalCost: fmt(totalCost) },
  });

  return materialJson(db, ctx.companyId, await getMaterialRow(db, ctx.companyId, id));
}

export async function listContractorMaterials(db: Queryable, companyId: string, projectId: string) {
  await getContractorProject(db, companyId, projectId);
  const r = await db.query<MaterialRow>(
    `SELECT ${MATERIAL_COLUMNS} FROM contractor_materials
      WHERE company_id = $1 AND project_id = $2 ORDER BY date, number`,
    [companyId, projectId],
  );
  const data = [];
  for (const row of r.rows) data.push(await materialJson(db, companyId, row));
  return { data };
}

export async function getContractorMaterial(db: Queryable, companyId: string, projectId: string, id: string) {
  const row = await getMaterialRow(db, companyId, id);
  if (row.project_id !== projectId) throw new LedgerError("Material record not found", 404);
  return materialJson(db, companyId, row);
}

export async function materialsSummary(db: Queryable, companyId: string, projectId: string) {
  await getContractorProject(db, companyId, projectId);
  const r = await db.query<{
    item_id: string; code: string; name: string; unit: string; qty: string; cost: string;
  }>(
    `SELECT l.item_id, i.code, i.name, i.unit,
            COALESCE(SUM(CASE WHEN m.type = 'USAGE' THEN l.qty ELSE -l.qty END),0) AS qty,
            COALESCE(SUM(CASE WHEN m.type = 'USAGE' THEN l.total_cost ELSE -l.total_cost END),0) AS cost
       FROM contractor_material_lines l
       JOIN contractor_materials m ON m.id = l.material_id
       JOIN items i ON i.id = l.item_id
      WHERE l.company_id = $1 AND m.project_id = $2
      GROUP BY l.item_id, i.code, i.name, i.unit
      ORDER BY i.code`,
    [companyId, projectId],
  );
  return {
    data: r.rows.map((x) => ({
      itemId: x.item_id,
      itemCode: x.code,
      itemName: x.name,
      unit: x.unit,
      usedQty: fmt(dec(x.qty)),
      usedCost: fmt(dec(x.cost)),
    })),
  };
}

// ------------------------------------------------------------ Surveys

function percentOf(volume: bigint, pct: bigint): bigint {
  return (volume * pct) / 1000000n;
}

async function surveyJson(db: Queryable, companyId: string, row: {
  id: string; project_id: string; number: string; date: string | Date; surveyor: string;
  memo: string; created_at: string | Date; created_by: string | null;
}) {
  const lines = await db.query<{
    id: string; rab_item_id: string; item_name: string; progress_pct: string;
    progress_volume: string; note: string;
  }>(
    `SELECT sl.id, sl.rab_item_id, ri.name AS item_name, sl.progress_pct,
            sl.progress_volume, sl.note
       FROM contractor_survey_lines sl
       JOIN contractor_rab_items ri ON ri.id = sl.rab_item_id
      WHERE sl.survey_id = $1 AND sl.company_id = $2
      ORDER BY ri.sort_order, ri.name`,
    [row.id, companyId],
  );
  return {
    id: row.id,
    projectId: row.project_id,
    number: row.number,
    date: dateOnly(row.date),
    surveyor: row.surveyor,
    memo: row.memo,
    createdBy: row.created_by,
    createdAt: row.created_at,
    lines: lines.rows.map((l) => ({
      id: l.id,
      rabItemId: l.rab_item_id,
      itemName: l.item_name,
      progressPct: fmt(dec(l.progress_pct)),
      progressVolume: fmt(dec(l.progress_volume)),
      note: l.note,
    })),
  };
}

export async function createSurvey(
  db: Queryable,
  ctx: Ctx,
  projectId: string,
  body: {
    date?: string;
    surveyor?: string;
    memo?: string;
    lines?: { rabItemId?: string; progressPct?: string | number; progressVolume?: string | number; note?: string }[];
  },
) {
  await getContractorProject(db, ctx.companyId, projectId);
  const date = requireDate(body?.date, "date");
  if (!Array.isArray(body.lines) || body.lines.length === 0) throw new LedgerError("lines required", 400);

  const prepared: {
    rabItemId: string;
    progressPct: bigint;
    progressVolume: bigint;
    note: string;
  }[] = [];
  for (const l of body.lines) {
    if (!l?.rabItemId) throw new LedgerError("rabItemId required per line", 400);
    if (!isUuid(l.rabItemId)) throw new LedgerError("RAB item not found", 404);
    const rab = await db.query<{ volume: string }>(
      `SELECT volume FROM contractor_rab_items WHERE id = $1 AND company_id = $2 AND project_id = $3`,
      [l.rabItemId, ctx.companyId, projectId],
    );
    if (!rab.rows.length) throw new LedgerError("RAB item not found", 404);
    if (l.progressPct === undefined || l.progressPct === null || l.progressPct === "") {
      throw new LedgerError("progressPct required", 400);
    }
    const pct = dec(l.progressPct);
    if (pct < 0n || pct > 1000000n) throw new LedgerError("progressPct must be between 0 and 100", 400);
    let progVol: bigint;
    if (l.progressVolume !== undefined && l.progressVolume !== null && l.progressVolume !== "") {
      progVol = dec(l.progressVolume);
      if (progVol < 0n) throw new LedgerError("progressVolume cannot be negative", 400);
    } else {
      progVol = percentOf(dec(rab.rows[0].volume), pct);
    }
    prepared.push({
      rabItemId: l.rabItemId,
      progressPct: pct,
      progressVolume: progVol,
      note: l.note ?? "",
    });
  }

  const number = await nextNumber(db, ctx.companyId, "CSV", "contractor_surveys", undefined, ctx.userId);
  const id = randomUUID();
  await db.query(
    `INSERT INTO contractor_surveys (id, company_id, project_id, number, date, surveyor, memo, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [id, ctx.companyId, projectId, number, date, body.surveyor ?? "", body.memo ?? "", ctx.userId],
  );
  for (const l of prepared) {
    await db.query(
      `INSERT INTO contractor_survey_lines
         (id, company_id, survey_id, rab_item_id, progress_pct, progress_volume, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [randomUUID(), ctx.companyId, id, l.rabItemId, fmt(l.progressPct), fmt(l.progressVolume), l.note],
    );
    await db.query(
      `UPDATE contractor_rab_items
          SET progress_pct = $1, progress_volume = $2
        WHERE id = $3 AND company_id = $4`,
      [fmt(l.progressPct), fmt(l.progressVolume), l.rabItemId, ctx.companyId],
    );
  }
  const projectPct = await computeRabProgress(db, ctx.companyId, projectId);
  await db.query(`UPDATE projects SET completion_pct = $1 WHERE id = $2 AND company_id = $3`, [
    fmt(projectPct),
    projectId,
    ctx.companyId,
  ]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "contractor_survey",
    entityId: id,
    detail: { number, projectId, projectCompletionPct: fmt(projectPct) },
  });
  const row = await db.query<{
    id: string; project_id: string; number: string; date: string | Date; surveyor: string;
    memo: string; created_at: string | Date; created_by: string | null;
  }>(
    `SELECT id, project_id, number, date, surveyor, memo, created_at, created_by
       FROM contractor_surveys WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  return { ...(await surveyJson(db, ctx.companyId, row.rows[0])), projectCompletionPct: fmt(projectPct) };
}

export async function listSurveys(db: Queryable, companyId: string, projectId: string) {
  await getContractorProject(db, companyId, projectId);
  const r = await db.query<{
    id: string; project_id: string; number: string; date: string | Date; surveyor: string;
    memo: string; created_at: string | Date; created_by: string | null;
  }>(
    `SELECT id, project_id, number, date, surveyor, memo, created_at, created_by
       FROM contractor_surveys WHERE company_id = $1 AND project_id = $2
      ORDER BY date, number`,
    [companyId, projectId],
  );
  const data = [];
  for (const row of r.rows) data.push(await surveyJson(db, companyId, row));
  return { data };
}

export async function getSurvey(db: Queryable, companyId: string, id: string) {
  if (!isUuid(id)) throw new LedgerError("Survey not found", 404);
  const r = await db.query<{
    id: string; project_id: string; number: string; date: string | Date; surveyor: string;
    memo: string; created_at: string | Date; created_by: string | null;
  }>(
    `SELECT id, project_id, number, date, surveyor, memo, created_at, created_by
       FROM contractor_surveys WHERE id = $1 AND company_id = $2`,
    [id, companyId],
  );
  if (!r.rows.length) throw new LedgerError("Survey not found", 404);
  return surveyJson(db, companyId, r.rows[0]);
}

// ------------------------------------------------------------ Closings

async function closingJson(db: Queryable, companyId: string, row: {
  id: string; project_id: string; number: string; date: string | Date; memo: string;
  total_cost: string; journal_id: string | null; created_by: string | null; created_at: string | Date;
}) {
  const lines = await db.query<{
    id: string; item_id: string; item_code: string; item_name: string; warehouse_id: string;
    warehouse_name: string | null; qty: string; unit_cost: string; total_cost: string;
  }>(
    `SELECT cl.id, cl.item_id, i.code AS item_code, i.name AS item_name, cl.warehouse_id,
            w.name AS warehouse_name, cl.qty, cl.unit_cost, cl.total_cost
       FROM contractor_closing_lines cl
       JOIN items i ON i.id = cl.item_id
       LEFT JOIN warehouses w ON w.id = cl.warehouse_id
      WHERE cl.closing_id = $1 AND cl.company_id = $2
      ORDER BY i.code, cl.id`,
    [row.id, companyId],
  );
  return {
    id: row.id,
    projectId: row.project_id,
    number: row.number,
    date: dateOnly(row.date),
    memo: row.memo,
    totalCost: fmt(dec(row.total_cost)),
    journalId: row.journal_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
    lines: lines.rows.map((l) => ({
      id: l.id,
      itemId: l.item_id,
      itemCode: l.item_code,
      itemName: l.item_name,
      warehouseId: l.warehouse_id,
      warehouseName: l.warehouse_name,
      qty: fmt(dec(l.qty)),
      unitCost: fmt(dec(l.unit_cost)),
      totalCost: fmt(dec(l.total_cost)),
    })),
  };
}

export async function createClosing(
  db: Queryable,
  ctx: Ctx,
  projectId: string,
  body: {
    date?: string;
    memo?: string;
    lines?: { itemId?: string; warehouseId?: string | null; qty?: string | number; unitCost?: string | number }[];
  },
) {
  const project = await getContractorProject(db, ctx.companyId, projectId);
  const date = requireDate(body?.date, "date");
  if (body.lines !== undefined && !Array.isArray(body.lines)) throw new LedgerError("lines must be an array", 400);
  const rawLines = body.lines ?? [];

  const prepared: {
    itemId: string;
    warehouseId: string;
    qty: bigint;
    unitCost: bigint;
    totalCost: bigint;
  }[] = [];
  for (const l of rawLines) {
    if (!l?.itemId) throw new LedgerError("itemId required per line", 400);
    const qty = positive(l.qty, "qty");
    await requireItem(db, ctx.companyId, l.itemId);
    let warehouseId: string;
    if (l.warehouseId) {
      warehouseId = (await requireWarehouse(db, ctx.companyId, l.warehouseId)).id;
    } else if (project.warehouse_id) {
      warehouseId = (await requireWarehouse(db, ctx.companyId, project.warehouse_id)).id;
    } else {
      warehouseId = await resolveWarehouseId(db, ctx.companyId);
    }
    let unitCost: bigint;
    if (l.unitCost !== undefined && l.unitCost !== null && l.unitCost !== "") {
      const uc = dec(l.unitCost);
      if (uc < 0n) throw new LedgerError("unitCost cannot be negative", 400);
      unitCost = uc > 0n ? uc : await itemAverage(db, ctx.companyId, l.itemId);
    } else {
      unitCost = await itemAverage(db, ctx.companyId, l.itemId);
    }
    prepared.push({
      itemId: l.itemId,
      warehouseId,
      qty,
      unitCost,
      totalCost: mulAmount(qty, unitCost),
    });
  }
  const totalCost = prepared.reduce((acc, l) => acc + l.totalCost, 0n);
  const number = await nextNumber(db, ctx.companyId, "CCL", "contractor_closings", undefined, ctx.userId);
  const id = randomUUID();
  await db.query(
    `INSERT INTO contractor_closings
       (id, company_id, project_id, number, date, memo, total_cost, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [id, ctx.companyId, projectId, number, date, body.memo ?? "", fmt(totalCost), ctx.userId],
  );
  for (const l of prepared) {
    await db.query(
      `INSERT INTO contractor_closing_lines
         (id, company_id, closing_id, item_id, warehouse_id, qty, unit_cost, total_cost)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [randomUUID(), ctx.companyId, id, l.itemId, l.warehouseId, fmt(l.qty), fmt(l.unitCost), fmt(l.totalCost)],
    );
  }

  let journalId: string | null = null;
  if (totalCost > 0n) {
    const inventoryAccount = await accountIdByCode(db, ctx.companyId, "1300");
    const expenseAccount = project.contractor_account_id
      ? project.contractor_account_id
      : await accountIdByCode(db, ctx.companyId, "5100");
    const journal = await postJournal(db, {
      companyId: ctx.companyId,
      date,
      memo: `Penyelesaian proyek ${number}`,
      source: number,
      userId: ctx.userId,
      lines: [
        { accountId: inventoryAccount, debit: fmt(totalCost), projectId },
        { accountId: expenseAccount, credit: fmt(totalCost), projectId },
      ],
    });
    journalId = journal.id;
    await db.query(`UPDATE contractor_closings SET journal_id = $1 WHERE id = $2 AND company_id = $3`, [
      journalId,
      id,
      ctx.companyId,
    ]);
  }

  for (const l of prepared) {
    await insertItemMovement(db, {
      companyId: ctx.companyId,
      itemId: l.itemId,
      warehouseId: l.warehouseId,
      type: "IN",
      date,
      qty: l.qty,
      unitCost: l.unitCost,
      amount: l.totalCost,
      refType: "CCL",
      refId: id,
      journalId,
      memo: number,
    });
  }

  await db.query(
    `UPDATE projects SET contractor_status = 'DONE' WHERE id = $1 AND company_id = $2`,
    [projectId, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "contractor_closing",
    entityId: id,
    detail: { number, projectId, totalCost: fmt(totalCost) },
  });
  const row = await db.query<{
    id: string; project_id: string; number: string; date: string | Date; memo: string;
    total_cost: string; journal_id: string | null; created_by: string | null; created_at: string | Date;
  }>(
    `SELECT id, project_id, number, date, memo, total_cost, journal_id, created_by, created_at
       FROM contractor_closings WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  return closingJson(db, ctx.companyId, row.rows[0]);
}

export async function listClosings(db: Queryable, companyId: string, projectId: string) {
  await getContractorProject(db, companyId, projectId);
  const r = await db.query<{
    id: string; project_id: string; number: string; date: string | Date; memo: string;
    total_cost: string; journal_id: string | null; created_by: string | null; created_at: string | Date;
  }>(
    `SELECT id, project_id, number, date, memo, total_cost, journal_id, created_by, created_at
       FROM contractor_closings WHERE company_id = $1 AND project_id = $2
      ORDER BY date, number`,
    [companyId, projectId],
  );
  const data = [];
  for (const row of r.rows) data.push(await closingJson(db, companyId, row));
  return { data };
}

// ------------------------------------------------------------ Monitoring & reports

export async function getMonitoring(db: Queryable, companyId: string, projectId: string) {
  const row = await getContractorProject(db, companyId, projectId);
  const summary = await computeProjectSummary(db, companyId, projectId);
  const counts = await db.query<{
    material_count: number; survey_count: number; allocation_count: number; last_survey_date: string | Date | null;
  }>(
    `SELECT
       (SELECT count(*)::int FROM contractor_materials WHERE company_id = $1 AND project_id = $2) AS material_count,
       (SELECT count(*)::int FROM contractor_surveys WHERE company_id = $1 AND project_id = $2) AS survey_count,
       (SELECT count(*)::int FROM contractor_allocations WHERE company_id = $1 AND project_id = $2) AS allocation_count,
       (SELECT max(date) FROM contractor_surveys WHERE company_id = $1 AND project_id = $2) AS last_survey_date`,
    [companyId, projectId],
  );
  const c = counts.rows[0];
  return {
    project: projectJson(row, summary),
    rabCost: fmt(summary.rabCost),
    rabPrice: fmt(summary.rabPrice),
    materialCost: fmt(summary.materialCost),
    actualCost: fmt(summary.actualCost),
    profitEstimate: fmt(summary.rabPrice - summary.materialCost),
    completionPct: fmt(dec(row.completion_pct)),
    materialCount: Number(c?.material_count ?? 0),
    surveyCount: Number(c?.survey_count ?? 0),
    allocationCount: Number(c?.allocation_count ?? 0),
    lastSurveyDate: dateOnly(c?.last_survey_date ?? null),
  };
}

export async function getTimeline(db: Queryable, companyId: string, projectId: string) {
  await getContractorProject(db, companyId, projectId);
  type Ev = {
    date: string;
    type: "MATERIAL" | "SURVEY" | "CLOSING" | "JOURNAL";
    refId: string;
    number: string;
    description: string;
    amount?: string;
    _createdAt: string;
  };
  const events: Ev[] = [];

  const materials = await db.query<{
    id: string; number: string; date: string | Date; type: string; total_cost: string; created_at: string | Date;
  }>(
    `SELECT id, number, date, type, total_cost, created_at FROM contractor_materials
      WHERE company_id = $1 AND project_id = $2`,
    [companyId, projectId],
  );
  for (const m of materials.rows) {
    events.push({
      date: dateOnly(m.date)!,
      type: "MATERIAL",
      refId: m.id,
      number: m.number,
      description:
        m.type === "USAGE" ? `Pemakaian bahan ${m.number}` : `Pengembalian bahan ${m.number}`,
      amount: fmt(dec(m.total_cost)),
      _createdAt: m.created_at instanceof Date ? m.created_at.toISOString() : String(m.created_at),
    });
  }

  const surveys = await db.query<{
    id: string; number: string; date: string | Date; surveyor: string; created_at: string | Date;
  }>(
    `SELECT id, number, date, surveyor, created_at FROM contractor_surveys
      WHERE company_id = $1 AND project_id = $2`,
    [companyId, projectId],
  );
  for (const s of surveys.rows) {
    events.push({
      date: dateOnly(s.date)!,
      type: "SURVEY",
      refId: s.id,
      number: s.number,
      description: s.surveyor ? `Survei ${s.number} oleh ${s.surveyor}` : `Survei ${s.number}`,
      _createdAt: s.created_at instanceof Date ? s.created_at.toISOString() : String(s.created_at),
    });
  }

  const closings = await db.query<{
    id: string; number: string; date: string | Date; total_cost: string; created_at: string | Date;
  }>(
    `SELECT id, number, date, total_cost, created_at FROM contractor_closings
      WHERE company_id = $1 AND project_id = $2`,
    [companyId, projectId],
  );
  for (const c of closings.rows) {
    events.push({
      date: dateOnly(c.date)!,
      type: "CLOSING",
      refId: c.id,
      number: c.number,
      description: `Penyelesaian proyek ${c.number}`,
      amount: fmt(dec(c.total_cost)),
      _createdAt: c.created_at instanceof Date ? c.created_at.toISOString() : String(c.created_at),
    });
  }

  const journals = await db.query<{
    id: string; number: string; date: string | Date; memo: string; created_at: string | Date; total_debit: string;
  }>(
    `SELECT j.id, j.number, j.date, j.memo, j.created_at,
            COALESCE((SELECT SUM(jl.debit) FROM journal_lines jl WHERE jl.journal_id = j.id),0) AS total_debit
       FROM journals j
       JOIN journal_lines jl ON jl.journal_id = j.id AND jl.project_id = $2
      WHERE j.company_id = $1 AND j.status = 'POSTED' AND j.source <> 'CLOSE'
      GROUP BY j.id, j.number, j.date, j.memo, j.created_at`,
    [companyId, projectId],
  );
  for (const j of journals.rows) {
    events.push({
      date: dateOnly(j.date)!,
      type: "JOURNAL",
      refId: j.id,
      number: j.number,
      description: j.memo,
      amount: fmt(dec(j.total_debit)),
      _createdAt: j.created_at instanceof Date ? j.created_at.toISOString() : String(j.created_at),
    });
  }

  events.sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    if (a._createdAt !== b._createdAt) return a._createdAt < b._createdAt ? -1 : 1;
    return 0;
  });
  return events.map(({ _createdAt, ...rest }) => rest);
}

function pctScaled(part: bigint, base: bigint): bigint {
  if (base === 0n) return 0n;
  return (part * 1000000n) / base;
}

export async function rabVsActual(db: Queryable, companyId: string, projectIdRaw?: string) {
  if (!projectIdRaw) throw new LedgerError("projectId required", 400);
  const project = await getContractorProject(db, companyId, projectIdRaw);
  const summary = await computeProjectSummary(db, companyId, project.id);
  const groups = await db.query<{
    id: string; code: string; name: string; description: string; sort_order: number;
  }>(
    `SELECT id, code, name, description, sort_order FROM contractor_rab_groups
      WHERE company_id = $1 AND project_id = $2 ORDER BY sort_order, name`,
    [companyId, project.id],
  );
  const items = await db.query<RabItemRow>(
    `SELECT ${RAB_ITEM_COLUMNS} FROM contractor_rab_items
      WHERE company_id = $1 AND project_id = $2 ORDER BY sort_order, name`,
    [companyId, project.id],
  );
  const actualRows = await db.query<{ rab_item_id: string; total: string }>(
    `SELECT l.rab_item_id,
            COALESCE(SUM(CASE WHEN m.type = 'USAGE' THEN l.total_cost ELSE -l.total_cost END),0) AS total
       FROM contractor_material_lines l
       JOIN contractor_materials m ON m.id = l.material_id
      WHERE l.company_id = $1 AND m.project_id = $2 AND l.rab_item_id IS NOT NULL
      GROUP BY l.rab_item_id`,
    [companyId, project.id],
  );
  const actualMap = new Map(actualRows.rows.map((r) => [r.rab_item_id, dec(r.total)]));

  return {
    projectId: project.id,
    projectName: project.name,
    rabCost: fmt(summary.rabCost),
    rabPrice: fmt(summary.rabPrice),
    actualMaterialCost: fmt(summary.materialCost),
    rabCostVariance: fmt(summary.rabCost - summary.materialCost),
    groups: groups.rows.map((g) => ({
      id: g.id,
      code: g.code,
      name: g.name,
      description: g.description,
      sortOrder: Number(g.sort_order ?? 0),
    })),
    items: items.rows.map((i) => {
      const budgetCost = dec(i.total_cost);
      const budgetPrice = dec(i.total_price);
      const actualCost = actualMap.get(i.id) ?? 0n;
      return {
        id: i.id,
        name: i.name,
        unit: i.unit,
        volume: fmt(dec(i.volume)),
        progressPct: fmt(dec(i.progress_pct)),
        budgetCost: fmt(budgetCost),
        budgetPrice: fmt(budgetPrice),
        actualCost: fmt(actualCost),
        variance: fmt(budgetCost - actualCost),
        actualPct: fmt(pctScaled(actualCost, budgetCost)),
      };
    }),
  };
}

export async function contractorProfitLoss(
  db: Queryable,
  companyId: string,
  projectIdRaw?: string,
  fromRaw?: string,
  toRaw?: string,
) {
  if (!projectIdRaw) throw new LedgerError("projectId required", 400);
  const project = await getContractorProject(db, companyId, projectIdRaw);
  const from = fromRaw && fromRaw !== "" ? fromRaw : null;
  const to = toRaw && toRaw !== "" ? toRaw : null;
  if (from && !isValidDateStr(from)) throw new LedgerError("Invalid date", 400);
  if (to && !isValidDateStr(to)) throw new LedgerError("Invalid date", 400);
  if (from && to && from > to) throw new LedgerError("from must be before or equal to to", 400);

  const params: unknown[] = [companyId, project.id];
  const cond = [
    "jl.company_id = $1",
    "jl.project_id = $2",
    "j.status = 'POSTED'",
    "j.source <> 'CLOSE'",
    "a.type IN ('REVENUE','EXPENSE')",
  ];
  if (from) {
    params.push(from);
    cond.push(`j.date >= $${params.length}`);
  }
  if (to) {
    params.push(to);
    cond.push(`j.date <= $${params.length}`);
  }
  const r = await db.query<{
    id: string; code: string; name: string; type: string; debit: string; credit: string;
  }>(
    `SELECT a.id, a.code, a.name, a.type,
            COALESCE(SUM(jl.debit),0) AS debit,
            COALESCE(SUM(jl.credit),0) AS credit
       FROM journal_lines jl
       JOIN journals j ON j.id = jl.journal_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE ${cond.join(" AND ")}
      GROUP BY a.id, a.code, a.name, a.type
      ORDER BY a.code`,
    params,
  );
  let revenue = 0n;
  let cost = 0n;
  const byAccount = [];
  for (const row of r.rows) {
    const amount = row.type === "REVENUE" ? dec(row.credit) - dec(row.debit) : dec(row.debit) - dec(row.credit);
    if (amount === 0n) continue;
    if (row.type === "REVENUE") revenue += amount;
    else cost += amount;
    byAccount.push({
      accountId: row.id,
      code: row.code,
      name: row.name,
      type: row.type,
      amount: fmt(amount),
    });
  }
  return {
    projectId: project.id,
    projectName: project.name,
    from,
    to,
    revenue: fmt(revenue),
    cost: fmt(cost),
    grossProfit: fmt(revenue - cost),
    netProfit: fmt(revenue - cost),
    byAccount,
  };
}

// ------------------------------------------------------------ F26.4: laporan proyek & cetak RAB

export async function contractorProjectSummary(db: Queryable, companyId: string) {
  const projects = await db.query<ContractorProjectRow>(
    `SELECT ${PROJECT_COLUMNS} FROM projects
      WHERE company_id = $1 AND is_contractor = true ORDER BY name`,
    [companyId],
  );
  const rows = [];
  let rabCostTotal = 0n;
  let rabPriceTotal = 0n;
  let materialCostTotal = 0n;
  let actualCostTotal = 0n;
  let billedTotal = 0n;
  for (const p of projects.rows) {
    const summary = await computeProjectSummary(db, companyId, p.id);
    const progress = await computeRabProgress(db, companyId, p.id);
    const billed = await db.query<{ total: string; count: string }>(
      `SELECT COALESCE(SUM(total),0) AS total, COUNT(*) AS count
         FROM sales_invoices WHERE company_id = $1 AND project_id = $2 AND status <> 'VOID'`,
      [companyId, p.id],
    );
    const billedAmt = dec(billed.rows[0]?.total ?? "0");
    rabCostTotal += summary.rabCost;
    rabPriceTotal += summary.rabPrice;
    materialCostTotal += summary.materialCost;
    actualCostTotal += summary.actualCost;
    billedTotal += billedAmt;
    rows.push({
      id: p.id,
      name: p.name,
      customerName: p.customer_name,
      contractNo: p.contract_no,
      contractorStatus: p.contractor_status,
      startDate: dateOnly(p.start_date),
      endDate: dateOnly(p.end_date),
      progressPct: fmt(progress),
      rabCost: fmt(summary.rabCost),
      rabPrice: fmt(summary.rabPrice),
      materialCost: fmt(summary.materialCost),
      actualCost: fmt(summary.actualCost),
      billed: fmt(billedAmt),
      invoiceCount: Number(billed.rows[0]?.count ?? 0),
      profitEstimate: fmt(summary.rabPrice - summary.materialCost),
      marginPct: summary.rabPrice === 0n
        ? "0.0000"
        : fmt(((summary.rabPrice - summary.materialCost) * dec("100")) / summary.rabPrice),
    });
  }
  return {
    rows,
    totals: {
      projectCount: rows.length,
      rabCost: fmt(rabCostTotal),
      rabPrice: fmt(rabPriceTotal),
      materialCost: fmt(materialCostTotal),
      actualCost: fmt(actualCostTotal),
      billed: fmt(billedTotal),
      profitEstimate: fmt(rabPriceTotal - materialCostTotal),
    },
  };
}

// ------------------------------------------------------------ project progress & surveys reports

export async function projectProgressReport(db: Queryable, companyId: string, projectIdRaw?: string) {
  const params: unknown[] = [companyId];
  let cond = "company_id = $1 AND is_contractor = true";
  if (projectIdRaw && projectIdRaw !== "") {
    if (!isUuid(projectIdRaw)) throw new LedgerError("Project not found", 404);
    params.push(projectIdRaw);
    cond += ` AND id = $${params.length}`;
  }
  const projects = await db.query<ContractorProjectRow>(
    `SELECT ${PROJECT_COLUMNS} FROM projects WHERE ${cond} ORDER BY name`,
    params,
  );
  const rows = [];
  let rabPriceTotal = 0n;
  let progressValueTotal = 0n;
  for (const p of projects.rows) {
    const rab = await db.query<{ items: string; rab_price: string; rab_cost: string }>(
      `SELECT COUNT(*)::text AS items, COALESCE(SUM(total_price),0) AS rab_price,
              COALESCE(SUM(total_cost),0) AS rab_cost
         FROM contractor_rab_items WHERE company_id = $1 AND project_id = $2`,
      [companyId, p.id],
    );
    const rabPrice = dec(rab.rows[0]?.rab_price ?? "0");
    const rabCost = dec(rab.rows[0]?.rab_cost ?? "0");
    const progress = await computeRabProgress(db, companyId, p.id);
    const progressValue = (rabPrice * progress) / dec("100");
    const surveys = await db.query<{ count: string; last_date: string | Date | null }>(
      `SELECT COUNT(*)::text AS count, MAX(date) AS last_date
         FROM contractor_surveys WHERE company_id = $1 AND project_id = $2`,
      [companyId, p.id],
    );
    rabPriceTotal += rabPrice;
    progressValueTotal += progressValue;
    rows.push({
      id: p.id,
      name: p.name,
      contractNo: p.contract_no,
      customer: p.customer_name,
      status: p.contractor_status,
      startDate: dateOnly(p.start_date),
      endDate: dateOnly(p.end_date),
      rabItems: Number(rab.rows[0]?.items ?? 0),
      rabCost: fmt(rabCost),
      rabPrice: fmt(rabPrice),
      progressPct: fmt(progress),
      progressValue: fmt(progressValue),
      remainingValue: fmt(rabPrice - progressValue),
      surveyCount: Number(surveys.rows[0]?.count ?? 0),
      lastSurveyDate: dateOnly(surveys.rows[0]?.last_date ?? null),
    });
  }
  return {
    rows,
    totals: {
      projectCount: rows.length,
      rabPrice: fmt(rabPriceTotal),
      progressValue: fmt(progressValueTotal),
      remainingValue: fmt(rabPriceTotal - progressValueTotal),
    },
  };
}

export async function projectSurveysReport(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  projectIdRaw?: string,
) {
  const from = fromRaw && fromRaw !== "" ? fromRaw : null;
  const to = toRaw && toRaw !== "" ? toRaw : null;
  if (from && !isValidDateStr(from)) throw new LedgerError("Invalid date", 400);
  if (to && !isValidDateStr(to)) throw new LedgerError("Invalid date", 400);
  if (from && to && from > to) throw new LedgerError("from must be before or equal to to", 400);

  const params: unknown[] = [companyId];
  const cond = ["s.company_id = $1"];
  if (from) {
    params.push(from);
    cond.push(`s.date >= $${params.length}`);
  }
  if (to) {
    params.push(to);
    cond.push(`s.date <= $${params.length}`);
  }
  if (projectIdRaw && projectIdRaw !== "") {
    if (!isUuid(projectIdRaw)) throw new LedgerError("Project not found", 404);
    params.push(projectIdRaw);
    cond.push(`s.project_id = $${params.length}`);
  }
  const r = await db.query<{
    id: string; project_id: string; project_name: string; number: string; date: string | Date;
    surveyor: string; memo: string;
  }>(
    `SELECT s.id, s.project_id, p.name AS project_name, s.number, s.date, s.surveyor, s.memo
       FROM contractor_surveys s
       JOIN projects p ON p.id = s.project_id AND p.company_id = s.company_id
      WHERE ${cond.join(" AND ")}
      ORDER BY s.date, s.number`,
    params,
  );
  const rows = [];
  for (const s of r.rows) {
    const lines = await db.query<{ progress_pct: string; total_price: string; total_cost: string }>(
      `SELECT sl.progress_pct, ri.total_price, ri.total_cost
         FROM contractor_survey_lines sl
         JOIN contractor_rab_items ri ON ri.id = sl.rab_item_id
        WHERE sl.survey_id = $1 AND sl.company_id = $2`,
      [s.id, companyId],
    );
    const pct = weightedProgress(lines.rows);
    rows.push({
      id: s.id,
      projectId: s.project_id,
      projectName: s.project_name,
      number: s.number,
      date: dateOnly(s.date),
      surveyor: s.surveyor,
      memo: s.memo,
      lineCount: lines.rows.length,
      progressPct: fmt(pct),
    });
  }
  return { rows, totals: { surveyCount: rows.length } };
}

export async function projectSurveyDetailReport(db: Queryable, companyId: string, surveyId: string) {
  if (!isUuid(surveyId)) throw new LedgerError("Survey not found", 404);
  const head = await db.query<{
    id: string; project_id: string; project_name: string; number: string; date: string | Date;
    surveyor: string; memo: string;
  }>(
    `SELECT s.id, s.project_id, p.name AS project_name, s.number, s.date, s.surveyor, s.memo
       FROM contractor_surveys s
       JOIN projects p ON p.id = s.project_id AND p.company_id = s.company_id
      WHERE s.id = $1 AND s.company_id = $2`,
    [surveyId, companyId],
  );
  const survey = head.rows[0];
  if (!survey) throw new LedgerError("Survey not found", 404);
  const lines = await db.query<{
    id: string; rab_item_id: string; item_name: string; unit: string; volume: string;
    total_price: string; progress_pct: string; progress_volume: string; note: string;
  }>(
    `SELECT sl.id, sl.rab_item_id, ri.name AS item_name, ri.unit, ri.volume, ri.total_price,
            sl.progress_pct, sl.progress_volume, sl.note
       FROM contractor_survey_lines sl
       JOIN contractor_rab_items ri ON ri.id = sl.rab_item_id
      WHERE sl.survey_id = $1 AND sl.company_id = $2
      ORDER BY ri.sort_order, ri.name`,
    [surveyId, companyId],
  );
  let rabPriceTotal = 0n;
  let progressValueTotal = 0n;
  const rows = lines.rows.map((l) => {
    const rabPrice = dec(l.total_price);
    const value = (rabPrice * dec(l.progress_pct)) / dec("100");
    rabPriceTotal += rabPrice;
    progressValueTotal += value;
    return {
      surveyId,
      itemId: l.rab_item_id,
      itemName: l.item_name,
      unit: l.unit,
      rabVolume: fmt(dec(l.volume)),
      rabPrice: fmt(rabPrice),
      progressPct: fmt(dec(l.progress_pct)),
      progressVolume: fmt(dec(l.progress_volume)),
      progressValue: fmt(value),
      note: l.note,
    };
  });
  return {
    surveyId,
    number: survey.number,
    date: dateOnly(survey.date),
    projectId: survey.project_id,
    projectName: survey.project_name,
    surveyor: survey.surveyor,
    memo: survey.memo,
    rows,
    totals: {
      lineCount: rows.length,
      rabPrice: fmt(rabPriceTotal),
      progressValue: fmt(progressValueTotal),
    },
  };
}

function escapeHtml(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function rupiah(v: string): string {
  const n = Number(v);
  return n.toLocaleString("id-ID", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export async function rabPrintHtml(db: Queryable, companyId: string, projectId: string) {
  const project = await getContractorProject(db, companyId, projectId);
  const rab = await getRab(db, companyId, projectId);
  const sections = [
    ...rab.groups.map((g) => ({ name: `${g.code ? g.code + " · " : ""}${g.name}`, items: g.items })),
    ...(rab.ungrouped.length ? [{ name: "Lain-lain", items: rab.ungrouped }] : []),
  ];
  const rowsHtml = sections
    .map((sec) => {
      const head = `<tr class="grp"><td colspan="8">${escapeHtml(sec.name)}</td></tr>`;
      const items = sec.items
        .map(
          (i) => `<tr>
            <td>${escapeHtml(i.name)}</td>
            <td>${escapeHtml(i.unit)}</td>
            <td class="num">${escapeHtml(i.formula || i.volume)}</td>
            <td class="num">${escapeHtml(i.volume)}</td>
            <td class="num">${rupiah(i.unitCost)}</td>
            <td class="num">${rupiah(i.totalCost)}</td>
            <td class="num">${rupiah(i.unitPrice)}</td>
            <td class="num">${rupiah(i.totalPrice)}</td>
          </tr>`,
        )
        .join("");
      return head + items;
    })
    .join("");
  return `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8" />
<title>RAB - ${escapeHtml(project.name)}</title>
<style>
  body { font-family: Arial, Helvetica, sans-serif; margin: 24px; color: #111; }
  h1 { font-size: 18px; margin: 0 0 4px; }
  h2 { font-size: 13px; font-weight: normal; color: #555; margin: 0 0 12px; }
  .meta { font-size: 12px; margin-bottom: 16px; line-height: 1.6; }
  table { border-collapse: collapse; width: 100%; font-size: 12px; }
  th, td { border: 1px solid #333; padding: 4px 6px; }
  th { background: #eee; }
  .num { text-align: right; }
  tr.grp td { background: #f5f5f5; font-weight: bold; }
  .totals { margin-top: 12px; font-size: 13px; }
  .print-btn { margin-bottom: 16px; padding: 6px 14px; font-size: 13px; }
  @media print { .print-btn { display: none; } }
</style>
</head>
<body>
<button class="print-btn" onclick="window.print()">Cetak</button>
<h1>RENCANA ANGGARAN BIAYA (RAB)</h1>
<h2>${escapeHtml(project.name)}</h2>
<div class="meta">
  Pelanggan: ${escapeHtml(project.customer_name || "-")}<br />
  No. Kontrak: ${escapeHtml(project.contract_no || "-")}<br />
  Periode: ${escapeHtml(dateOnly(project.start_date) || "-")} s/d ${escapeHtml(dateOnly(project.end_date) || "-")}<br />
  Alamat: ${escapeHtml(project.address || "-")}
</div>
<table>
  <thead><tr><th>Uraian Pekerjaan</th><th>Satuan</th><th class="num">Formula</th><th class="num">Volume</th>
  <th class="num">Harga Satuan Biaya</th><th class="num">Total Biaya</th>
  <th class="num">Harga Satuan Jual</th><th class="num">Total Harga</th></tr></thead>
  <tbody>${rowsHtml || `<tr><td colspan="8">Belum ada item RAB</td></tr>`}</tbody>
</table>
<div class="totals">
  Total Biaya RAB: <b>${rupiah(rab.totals.totalCost)}</b><br />
  Subtotal Harga RAB: <b>${rupiah(rab.totals.totalPrice)}</b><br />
  Diskon (${escapeHtml(String(Number(rab.adjustments.discountPct)))}%): <b>${rupiah(rab.adjustments.discountAmount)}</b><br />
  Fee Kontraktor (${escapeHtml(String(Number(rab.adjustments.contractorFeePct)))}%): <b>${rupiah(rab.adjustments.contractorFeeAmount)}</b><br />
  DPP: <b>${rupiah(rab.adjustments.dpp)}</b><br />
  PPN (${escapeHtml(String(Number(rab.adjustments.taxPct)))}%): <b>${rupiah(rab.adjustments.taxAmount)}</b><br />
  Grand Total: <b>${rupiah(rab.adjustments.grandTotal)}</b><br />
  Progres RAB: <b>${escapeHtml(rab.totals.progressPct)}%</b><br />
  Status RAB: <b>${escapeHtml(rab.status || "DRAFT")}</b>
</div>
</body>
</html>`;
}

// ------------------------------------------------------------ project materials reports

function materialPeriod(fromRaw?: string, toRaw?: string) {
  const from = fromRaw && fromRaw !== "" ? fromRaw : null;
  const to = toRaw && toRaw !== "" ? toRaw : null;
  if (from && !isValidDateStr(from)) throw new LedgerError("Invalid date", 400);
  if (to && !isValidDateStr(to)) throw new LedgerError("Invalid date", 400);
  if (from && to && from > to) throw new LedgerError("from must be before or equal to to", 400);
  return { from, to };
}

export async function projectMaterialsReport(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  projectIdRaw?: string,
  itemRaw?: string,
) {
  const { from, to } = materialPeriod(fromRaw, toRaw);
  const params: unknown[] = [companyId];
  const cond = ["m.company_id = $1"];
  if (from) {
    params.push(from);
    cond.push(`m.date >= $${params.length}`);
  }
  if (to) {
    params.push(to);
    cond.push(`m.date <= $${params.length}`);
  }
  if (projectIdRaw && projectIdRaw !== "") {
    if (!isUuid(projectIdRaw)) throw new LedgerError("Project not found", 404);
    params.push(projectIdRaw);
    cond.push(`m.project_id = $${params.length}`);
  }
  if (itemRaw && itemRaw.trim() !== "") {
    params.push(`%${itemRaw.trim()}%`);
    cond.push(`(i.code ILIKE $${params.length} OR i.name ILIKE $${params.length})`);
  }
  const r = await db.query<{
    id: string;
    project_id: string;
    project_name: string;
    number: string;
    date: string | Date;
    type: string;
    warehouse_name: string | null;
    memo: string;
    line_count: string;
    qty: string;
    amount: string;
  }>(
    `SELECT m.id, m.project_id, p.name AS project_name, m.number, m.date, m.type,
            w.name AS warehouse_name, m.memo,
            COUNT(DISTINCT l.id)::text AS line_count,
            COALESCE(SUM(l.qty),0) AS qty,
            COALESCE(SUM(l.total_cost),0) AS amount
       FROM contractor_materials m
       JOIN projects p ON p.id = m.project_id AND p.company_id = m.company_id
       LEFT JOIN warehouses w ON w.id = m.warehouse_id AND w.company_id = m.company_id
       LEFT JOIN contractor_material_lines l ON l.material_id = m.id AND l.company_id = m.company_id
       LEFT JOIN items i ON i.id = l.item_id AND i.company_id = m.company_id
      WHERE ${cond.join(" AND ")}
      GROUP BY m.id, p.name, w.name
      ORDER BY m.date, m.number`,
    params,
  );
  let qtyTotal = 0n;
  let amountTotal = 0n;
  const rows = r.rows.map((x) => {
    const qty = dec(x.qty);
    const amount = dec(x.amount);
    qtyTotal += qty;
    amountTotal += amount;
    return {
      id: x.id,
      projectId: x.project_id,
      projectName: x.project_name,
      number: x.number,
      date: dateOnly(x.date),
      type: x.type,
      warehouse: x.warehouse_name ?? "",
      memo: x.memo,
      lineCount: Number(x.line_count),
      qty: fmt(qty),
      amount: fmt(amount),
    };
  });
  return {
    rows,
    totals: {
      documentCount: rows.length,
      lineCount: rows.reduce((a, x) => a + x.lineCount, 0),
      qty: fmt(qtyTotal),
      amount: fmt(amountTotal),
    },
  };
}

export async function projectMaterialsDetailReport(
  db: Queryable,
  companyId: string,
  fromRaw?: string,
  toRaw?: string,
  projectIdRaw?: string,
  itemRaw?: string,
) {
  const { from, to } = materialPeriod(fromRaw, toRaw);
  const params: unknown[] = [companyId];
  const cond = ["m.company_id = $1"];
  if (from) {
    params.push(from);
    cond.push(`m.date >= $${params.length}`);
  }
  if (to) {
    params.push(to);
    cond.push(`m.date <= $${params.length}`);
  }
  if (projectIdRaw && projectIdRaw !== "") {
    if (!isUuid(projectIdRaw)) throw new LedgerError("Project not found", 404);
    params.push(projectIdRaw);
    cond.push(`m.project_id = $${params.length}`);
  }
  if (itemRaw && itemRaw.trim() !== "") {
    params.push(`%${itemRaw.trim()}%`);
    cond.push(`(i.code ILIKE $${params.length} OR i.name ILIKE $${params.length})`);
  }
  const r = await db.query<{
    project_id: string;
    project_name: string;
    item_id: string;
    code: string;
    name: string;
    unit: string;
    usage_qty: string;
    return_qty: string;
    usage_cost: string;
    return_cost: string;
  }>(
    `SELECT m.project_id, p.name AS project_name, l.item_id, i.code, i.name, i.unit,
            COALESCE(SUM(CASE WHEN m.type = 'USAGE' THEN l.qty ELSE 0 END),0) AS usage_qty,
            COALESCE(SUM(CASE WHEN m.type = 'RETURN' THEN l.qty ELSE 0 END),0) AS return_qty,
            COALESCE(SUM(CASE WHEN m.type = 'USAGE' THEN l.total_cost ELSE 0 END),0) AS usage_cost,
            COALESCE(SUM(CASE WHEN m.type = 'RETURN' THEN l.total_cost ELSE 0 END),0) AS return_cost
       FROM contractor_material_lines l
       JOIN contractor_materials m ON m.id = l.material_id AND m.company_id = l.company_id
       JOIN projects p ON p.id = m.project_id AND p.company_id = m.company_id
       JOIN items i ON i.id = l.item_id AND i.company_id = m.company_id
      WHERE ${cond.join(" AND ")}
      GROUP BY m.project_id, p.name, l.item_id, i.code, i.name, i.unit
      ORDER BY p.name, i.code`,
    params,
  );
  let usedQtyTotal = 0n;
  let usedCostTotal = 0n;
  const rows = r.rows.map((x) => {
    const usedQty = dec(x.usage_qty) - dec(x.return_qty);
    const usedCost = dec(x.usage_cost) - dec(x.return_cost);
    usedQtyTotal += usedQty;
    usedCostTotal += usedCost;
    return {
      projectId: x.project_id,
      projectName: x.project_name,
      itemId: x.item_id,
      itemCode: x.code,
      itemName: x.name,
      unit: x.unit,
      usageQty: fmt(dec(x.usage_qty)),
      returnQty: fmt(dec(x.return_qty)),
      usedQty: fmt(usedQty),
      usageCost: fmt(dec(x.usage_cost)),
      returnCost: fmt(dec(x.return_cost)),
      usedCost: fmt(usedCost),
    };
  });
  return {
    rows,
    totals: {
      rowCount: rows.length,
      usedQty: fmt(usedQtyTotal),
      usedCost: fmt(usedCostTotal),
    },
  };
}

export async function rabExportTable(db: Queryable, companyId: string, projectId: string) {
  const project = await getContractorProject(db, companyId, projectId);
  const rab = await getRab(db, companyId, projectId);
  const headers = [
    "Kelompok",
    "Uraian",
    "Satuan",
    "Formula",
    "Volume",
    "Komponen Material",
    "Komponen Tenaga Kerja",
    "Komponen Overhead",
    "Harga Satuan Biaya",
    "Total Biaya",
    "Harga Satuan Jual",
    "Total Harga",
  ];
  const rows: (string | number | null | undefined)[][] = [];
  const pushItems = (groupName: string, items: typeof rab.ungrouped) => {
    for (const i of items) {
      rows.push([
        groupName,
        i.name,
        i.unit,
        i.formula,
        i.volume,
        i.materialCost,
        i.laborCost,
        i.overheadCost,
        i.unitCost,
        i.totalCost,
        i.unitPrice,
        i.totalPrice,
      ]);
    }
  };
  for (const g of rab.groups) pushItems(`${g.code ? g.code + " - " : ""}${g.name}`, g.items);
  pushItems("Lain-lain", rab.ungrouped);
  const pad = ["", "", "", "", "", "", "", "", "", "", "", ""];
  const summary: [string, string][] = [
    ["Subtotal Harga RAB", rab.totals.totalPrice],
    [`Diskon (${rab.adjustments.discountPct}%)`, rab.adjustments.discountAmount],
    [`Fee Kontraktor (${rab.adjustments.contractorFeePct}%)`, rab.adjustments.contractorFeeAmount],
    ["DPP", rab.adjustments.dpp],
    [`PPN (${rab.adjustments.taxPct}%)`, rab.adjustments.taxAmount],
    ["Grand Total", rab.adjustments.grandTotal],
    ["Status RAB", rab.status || "DRAFT"],
  ];
  for (const [label, value] of summary) {
    rows.push([label, ...pad.slice(1, 11), value]);
  }
  const slug = project.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || projectId;
  return { filename: `rab-${slug}.csv`, header: headers, rows };
}
