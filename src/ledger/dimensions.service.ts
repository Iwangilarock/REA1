import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError } from "../ledger.js";
import { isValidDateStr } from "./terms.js";

function dateOnly(v: string | Date | null): string | null {
  if (v === null || v === undefined) return null;
  return v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
}

function requireName(v: unknown, label: string): string {
  const name = typeof v === "string" ? v.trim() : "";
  if (!name) throw new LedgerError(`${label} name required`, 400);
  return name;
}

// ------------------------------------------------------------ Branches

interface BranchRow {
  id: string;
  company_id: string;
  name: string;
  phone: string;
  address: string;
  is_active: boolean;
  created_at: string | Date;
}

function branchJson(r: BranchRow) {
  return {
    id: r.id,
    companyId: r.company_id,
    name: r.name,
    phone: r.phone,
    address: r.address,
    isActive: Boolean(r.is_active),
    createdAt: r.created_at,
  };
}

const BRANCH_SELECT = `SELECT id, company_id, name, phone, address, is_active, created_at FROM branches`;

async function getBranchRow(db: Queryable, companyId: string, id: string): Promise<BranchRow> {
  const r = await db.query<BranchRow>(`${BRANCH_SELECT} WHERE id = $1 AND company_id = $2`, [id, companyId]);
  if (!r.rows.length) throw new LedgerError("Branch not found", 404);
  return r.rows[0];
}

export async function listBranches(db: Queryable, companyId: string) {
  const r = await db.query<BranchRow>(`${BRANCH_SELECT} WHERE company_id = $1 ORDER BY name`, [companyId]);
  return { data: r.rows.map(branchJson) };
}

export async function createBranch(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: { name?: string; phone?: string; address?: string; isActive?: boolean },
) {
  const name = requireName(body?.name, "Branch");
  const dup = await db.query(`SELECT 1 FROM branches WHERE company_id = $1 AND name = $2`, [
    ctx.companyId,
    name,
  ]);
  if (dup.rows.length) throw new LedgerError("Branch already exists", 409);
  const id = randomUUID();
  await db.query(
    `INSERT INTO branches (id, company_id, name, phone, address, is_active)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [id, ctx.companyId, name, body?.phone ?? "", body?.address ?? "", body?.isActive === false ? false : true],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "branch",
    entityId: id,
    detail: { name },
  });
  return branchJson(await getBranchRow(db, ctx.companyId, id));
}

export async function updateBranch(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: { name?: string; phone?: string; address?: string; isActive?: boolean },
) {
  const cur = await getBranchRow(db, ctx.companyId, id);
  const name = body?.name === undefined ? cur.name : requireName(body.name, "Branch");
  if (name !== cur.name) {
    const dup = await db.query(`SELECT 1 FROM branches WHERE company_id = $1 AND name = $2 AND id <> $3`, [
      ctx.companyId,
      name,
      id,
    ]);
    if (dup.rows.length) throw new LedgerError("Branch already exists", 409);
  }
  const phone = body?.phone === undefined ? cur.phone : String(body.phone);
  const address = body?.address === undefined ? cur.address : String(body.address);
  const isActive = body?.isActive === undefined ? Boolean(cur.is_active) : Boolean(body.isActive);
  await db.query(
    `UPDATE branches SET name = $1, phone = $2, address = $3, is_active = $4
      WHERE id = $5 AND company_id = $6`,
    [name, phone, address, isActive, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "branch",
    entityId: id,
    detail: { name, isActive },
  });
  return branchJson(await getBranchRow(db, ctx.companyId, id));
}

export async function deleteBranch(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  await getBranchRow(db, ctx.companyId, id);
  const used = await db.query(`SELECT 1 FROM journal_lines WHERE branch_id = $1 LIMIT 1`, [id]);
  if (used.rows.length) throw new LedgerError("Branch is in use", 409);
  await db.query(`DELETE FROM branches WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "DELETE",
    entity: "branch",
    entityId: id,
    detail: {},
  });
  return { deleted: true };
}

// ------------------------------------------------------------ Departments

interface DepartmentRow {
  id: string;
  company_id: string;
  name: string;
  description: string;
  parent_id: string | null;
  is_active: boolean;
  created_at: string | Date;
}

function departmentJson(r: DepartmentRow) {
  return {
    id: r.id,
    companyId: r.company_id,
    name: r.name,
    description: r.description,
    parentId: r.parent_id,
    isActive: Boolean(r.is_active),
    createdAt: r.created_at,
  };
}

const DEPARTMENT_SELECT = `SELECT id, company_id, name, description, parent_id, is_active, created_at FROM departments`;

async function getDepartmentRow(db: Queryable, companyId: string, id: string): Promise<DepartmentRow> {
  const r = await db.query<DepartmentRow>(`${DEPARTMENT_SELECT} WHERE id = $1 AND company_id = $2`, [
    id,
    companyId,
  ]);
  if (!r.rows.length) throw new LedgerError("Department not found", 404);
  return r.rows[0];
}

async function validateParent(
  db: Queryable,
  table: "departments" | "projects",
  companyId: string,
  selfId: string | null,
  parentId: string | null | undefined,
): Promise<string | null> {
  if (parentId === undefined || parentId === null || parentId === "") return null;
  if (typeof parentId !== "string") throw new LedgerError("Parent not found", 400);
  if (selfId && parentId === selfId) throw new LedgerError("Parent cannot be itself", 400);
  const p = await db.query(`SELECT id FROM ${table} WHERE id = $1 AND company_id = $2`, [
    parentId,
    companyId,
  ]);
  if (!p.rows.length) throw new LedgerError("Parent not found", 400);
  if (selfId) {
    let cur: string | null = parentId;
    let depth = 0;
    while (cur) {
      if (cur === selfId) throw new LedgerError("Parent cycle detected", 400);
      if (++depth > 100) throw new LedgerError("Parent cycle detected", 400);
      const parentRow: { rows: { parent_id: string | null }[] } = await db.query<{
        parent_id: string | null;
      }>(`SELECT parent_id FROM ${table} WHERE id = $1 AND company_id = $2`, [cur, companyId]);
      cur = parentRow.rows[0]?.parent_id ?? null;
    }
  }
  return parentId;
}

export async function listDepartments(db: Queryable, companyId: string) {
  const r = await db.query<DepartmentRow>(
    `${DEPARTMENT_SELECT} WHERE company_id = $1 ORDER BY name`,
    [companyId],
  );
  return { data: r.rows.map(departmentJson) };
}

export async function createDepartment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    name?: string;
    description?: string;
    parentId?: string | null;
    isActive?: boolean;
  },
) {
  const name = requireName(body?.name, "Department");
  const dup = await db.query(`SELECT 1 FROM departments WHERE company_id = $1 AND name = $2`, [
    ctx.companyId,
    name,
  ]);
  if (dup.rows.length) throw new LedgerError("Department already exists", 409);
  const parentId = await validateParent(db, "departments", ctx.companyId, null, body?.parentId);
  const id = randomUUID();
  await db.query(
    `INSERT INTO departments (id, company_id, name, description, parent_id, is_active)
     VALUES ($1,$2,$3,$4,$5,$6)`,
    [
      id,
      ctx.companyId,
      name,
      body?.description ?? "",
      parentId,
      body?.isActive === false ? false : true,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "department",
    entityId: id,
    detail: { name, parentId },
  });
  return departmentJson(await getDepartmentRow(db, ctx.companyId, id));
}

export async function updateDepartment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: {
    name?: string;
    description?: string;
    parentId?: string | null;
    isActive?: boolean;
  },
) {
  const cur = await getDepartmentRow(db, ctx.companyId, id);
  const name = body?.name === undefined ? cur.name : requireName(body.name, "Department");
  if (name !== cur.name) {
    const dup = await db.query(
      `SELECT 1 FROM departments WHERE company_id = $1 AND name = $2 AND id <> $3`,
      [ctx.companyId, name, id],
    );
    if (dup.rows.length) throw new LedgerError("Department already exists", 409);
  }
  const parentId =
    body?.parentId === undefined
      ? cur.parent_id
      : await validateParent(db, "departments", ctx.companyId, id, body.parentId);
  const description = body?.description === undefined ? cur.description : String(body.description);
  const isActive = body?.isActive === undefined ? Boolean(cur.is_active) : Boolean(body.isActive);
  await db.query(
    `UPDATE departments SET name = $1, description = $2, parent_id = $3, is_active = $4
      WHERE id = $5 AND company_id = $6`,
    [name, description, parentId, isActive, id, ctx.companyId],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "department",
    entityId: id,
    detail: { name, parentId, isActive },
  });
  return departmentJson(await getDepartmentRow(db, ctx.companyId, id));
}

export async function deleteDepartment(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  await getDepartmentRow(db, ctx.companyId, id);
  const used = await db.query(`SELECT 1 FROM journal_lines WHERE department_id = $1 LIMIT 1`, [id]);
  if (used.rows.length) throw new LedgerError("Department is in use", 409);
  const children = await db.query(`SELECT 1 FROM departments WHERE parent_id = $1 LIMIT 1`, [id]);
  if (children.rows.length) throw new LedgerError("Department has children", 409);
  await db.query(`DELETE FROM departments WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "DELETE",
    entity: "department",
    entityId: id,
    detail: {},
  });
  return { deleted: true };
}

// ------------------------------------------------------------ Projects

interface ProjectRow {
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
}

function projectJson(r: ProjectRow) {
  return {
    id: r.id,
    companyId: r.company_id,
    name: r.name,
    description: r.description,
    parentId: r.parent_id,
    contractNo: r.contract_no,
    contactName: r.contact_name,
    managerName: r.manager_name,
    startDate: dateOnly(r.start_date),
    endDate: dateOnly(r.end_date),
    completionPct: fmt(dec(r.completion_pct)),
    customerName: r.customer_name,
    address: r.address,
    isActive: Boolean(r.is_active),
    createdAt: r.created_at,
  };
}

const PROJECT_SELECT = `SELECT id, company_id, name, description, parent_id, contract_no,
       contact_name, manager_name, start_date, end_date, completion_pct,
       customer_name, address, is_active, created_at FROM projects`;

async function getProjectRow(db: Queryable, companyId: string, id: string): Promise<ProjectRow> {
  const r = await db.query<ProjectRow>(`${PROJECT_SELECT} WHERE id = $1 AND company_id = $2`, [
    id,
    companyId,
  ]);
  if (!r.rows.length) throw new LedgerError("Project not found", 404);
  return r.rows[0];
}

export interface ProjectInput {
  name?: string;
  description?: string;
  parentId?: string | null;
  contractNo?: string;
  contactName?: string;
  managerName?: string;
  startDate?: string | null;
  endDate?: string | null;
  completionPct?: string | number;
  customerName?: string;
  address?: string;
  isActive?: boolean;
}

function parseProjectDates(body: ProjectInput): {
  startDate: string | null;
  endDate: string | null;
  completionPct: string;
} {
  let startDate: string | null = null;
  let endDate: string | null = null;
  if (body.startDate !== undefined && body.startDate !== null && body.startDate !== "") {
    if (!isValidDateStr(body.startDate)) throw new LedgerError("Invalid startDate", 400);
    startDate = body.startDate;
  }
  if (body.endDate !== undefined && body.endDate !== null && body.endDate !== "") {
    if (!isValidDateStr(body.endDate)) throw new LedgerError("Invalid endDate", 400);
    endDate = body.endDate;
  }
  if (startDate && endDate && endDate < startDate) {
    throw new LedgerError("endDate before startDate", 400);
  }
  const completion =
    body.completionPct === undefined || body.completionPct === null || body.completionPct === ""
      ? 0n
      : dec(body.completionPct);
  if (completion < 0n || completion > 1000000n) {
    throw new LedgerError("completionPct must be between 0 and 100", 400);
  }
  return { startDate, endDate, completionPct: fmt(completion) };
}

export async function listProjects(db: Queryable, companyId: string) {
  const r = await db.query<ProjectRow>(`${PROJECT_SELECT} WHERE company_id = $1 ORDER BY name`, [
    companyId,
  ]);
  return { data: r.rows.map(projectJson) };
}

export async function createProject(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: ProjectInput,
) {
  const name = requireName(body?.name, "Project");
  const dup = await db.query(`SELECT 1 FROM projects WHERE company_id = $1 AND name = $2`, [
    ctx.companyId,
    name,
  ]);
  if (dup.rows.length) throw new LedgerError("Project already exists", 409);
  const parentId = await validateParent(db, "projects", ctx.companyId, null, body?.parentId);
  const dates = parseProjectDates(body ?? {});
  const id = randomUUID();
  await db.query(
    `INSERT INTO projects
       (id, company_id, name, description, parent_id, contract_no, contact_name,
        manager_name, start_date, end_date, completion_pct, customer_name, address, is_active)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [
      id,
      ctx.companyId,
      name,
      body?.description ?? "",
      parentId,
      body?.contractNo ?? "",
      body?.contactName ?? "",
      body?.managerName ?? "",
      dates.startDate,
      dates.endDate,
      dates.completionPct,
      body?.customerName ?? "",
      body?.address ?? "",
      body?.isActive === false ? false : true,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "CREATE",
    entity: "project",
    entityId: id,
    detail: { name, parentId },
  });
  return projectJson(await getProjectRow(db, ctx.companyId, id));
}

export async function updateProject(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
  body: ProjectInput,
) {
  const cur = await getProjectRow(db, ctx.companyId, id);
  const name = body?.name === undefined ? cur.name : requireName(body.name, "Project");
  if (name !== cur.name) {
    const dup = await db.query(
      `SELECT 1 FROM projects WHERE company_id = $1 AND name = $2 AND id <> $3`,
      [ctx.companyId, name, id],
    );
    if (dup.rows.length) throw new LedgerError("Project already exists", 409);
  }
  const parentId =
    body?.parentId === undefined
      ? cur.parent_id
      : await validateParent(db, "projects", ctx.companyId, id, body.parentId);
  const dates = parseProjectDates({
    startDate: body?.startDate === undefined ? dateOnly(cur.start_date) : body.startDate,
    endDate: body?.endDate === undefined ? dateOnly(cur.end_date) : body.endDate,
    completionPct: body?.completionPct === undefined ? cur.completion_pct : body.completionPct,
  });
  const description = body?.description === undefined ? cur.description : String(body.description);
  const contractNo = body?.contractNo === undefined ? cur.contract_no : String(body.contractNo);
  const contactName = body?.contactName === undefined ? cur.contact_name : String(body.contactName);
  const managerName = body?.managerName === undefined ? cur.manager_name : String(body.managerName);
  const customerName = body?.customerName === undefined ? cur.customer_name : String(body.customerName);
  const address = body?.address === undefined ? cur.address : String(body.address);
  const isActive = body?.isActive === undefined ? Boolean(cur.is_active) : Boolean(body.isActive);
  await db.query(
    `UPDATE projects
        SET name = $1, description = $2, parent_id = $3, contract_no = $4, contact_name = $5,
            manager_name = $6, start_date = $7, end_date = $8, completion_pct = $9,
            customer_name = $10, address = $11, is_active = $12
      WHERE id = $13 AND company_id = $14`,
    [
      name,
      description,
      parentId,
      contractNo,
      contactName,
      managerName,
      dates.startDate,
      dates.endDate,
      dates.completionPct,
      customerName,
      address,
      isActive,
      id,
      ctx.companyId,
    ],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "UPDATE",
    entity: "project",
    entityId: id,
    detail: { name, parentId, isActive },
  });
  return projectJson(await getProjectRow(db, ctx.companyId, id));
}

export async function deleteProject(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  await getProjectRow(db, ctx.companyId, id);
  const used = await db.query(`SELECT 1 FROM journal_lines WHERE project_id = $1 LIMIT 1`, [id]);
  if (used.rows.length) throw new LedgerError("Project is in use", 409);
  const children = await db.query(`SELECT 1 FROM projects WHERE parent_id = $1 LIMIT 1`, [id]);
  if (children.rows.length) throw new LedgerError("Project has children", 409);
  await db.query(`DELETE FROM projects WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "DELETE",
    entity: "project",
    entityId: id,
    detail: {},
  });
  return { deleted: true };
}
