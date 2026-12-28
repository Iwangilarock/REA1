import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";
import { getDb } from "../src/db.js";

let app: INestApplication;
let base: string;

async function call(
  path: string,
  opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {},
) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.companyId) headers["X-Company-Id"] = opts.companyId;
  const method = opts.method ?? (opts.body !== undefined ? "POST" : "GET");
  const res = await fetch(base + path, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* non-json */
  }
  return { status: res.status, body };
}

interface ApiOpts {
  body?: unknown;
  method?: string;
}

interface Ctx {
  token: string;
  companyId: string;
  userId: string;
  email: string;
  acc: (code: string) => string;
  api: (path: string, opts?: ApiOpts) => Promise<{ status: number; body: any }>;
}

function makeApi(token: string, companyId: string) {
  return (path: string, opts: ApiOpts = {}) =>
    call(`/api/v1${path}`, {
      token,
      companyId,
      body: opts.body,
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    });
}

async function registerUser(label = "u") {
  const email = `${label}${randomUUID()}@example.com`;
  const reg = await call("/api/v1/auth/register", {
    body: { email, password: "secret123", companyName: `${label} Co` },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return {
    token: reg.body.token as string,
    companyId: reg.body.company.id as string,
    userId: reg.body.user.id as string,
    email,
  };
}

async function loginUser(email: string, companyId: string) {
  const res = await call("/api/v1/auth/login", {
    body: { email, password: "secret123", companyId },
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { token: string; role: string; company: { id: string } };
}

async function setup(): Promise<Ctx> {
  const user = await registerUser("owner");
  const token = user.token;
  const companyId = user.companyId;
  const accounts = await call("/api/v1/accounts", { token, companyId });
  const list = accounts.body.data as { id: string; code: string }[];
  const acc = (code: string) => {
    const a = list.find((x) => x.code === code);
    if (!a) throw new Error(`account ${code} missing`);
    return a.id;
  };
  return {
    token,
    companyId,
    userId: user.userId,
    email: user.email,
    acc,
    api: makeApi(token, companyId),
  };
}

function journalLines(
  s: Ctx,
  amount: string,
  dims: { branchId?: string | null; departmentId?: string | null; projectId?: string | null } = {},
) {
  return [
    {
      accountId: s.acc("4100"),
      credit: amount,
      branchId: dims.branchId ?? null,
      departmentId: dims.departmentId ?? null,
      projectId: dims.projectId ?? null,
    },
    {
      accountId: s.acc("1110"),
      debit: amount,
      branchId: dims.branchId ?? null,
      departmentId: dims.departmentId ?? null,
      projectId: dims.projectId ?? null,
    },
  ];
}

async function postJournal(
  s: { api: (path: string, opts?: ApiOpts) => Promise<{ status: number; body: any }> },
  date: string,
  lines: Record<string, unknown>[],
  memo = "",
) {
  return s.api("/journals", { body: { date, memo, lines } });
}

async function createBranch(s: Ctx, name: string, over: Record<string, unknown> = {}) {
  const r = await s.api("/branches", { body: { name, ...over } });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; name: string };
}

async function createGroup(
  s: Ctx,
  name: string,
  over: Record<string, unknown> = {},
) {
  const r = await s.api("/access-groups", { body: { name, ...over } });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; name: string };
}

async function setPermissions(s: Ctx, groupId: string, permissions: Record<string, boolean>) {
  const r = await s.api(`/access-groups/${groupId}/permissions`, {
    method: "PUT",
    body: { permissions },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body;
}

async function invite(
  s: Ctx,
  user: { email: string },
  body: { role: string; groupId?: string | null; branchIds?: string[] },
) {
  return s.api(`/companies/${s.companyId}/users`, {
    body: { email: user.email, ...body },
  });
}

async function inviteOk(
  s: Ctx,
  user: { email: string },
  body: { role: string; groupId?: string | null; branchIds?: string[] },
) {
  const r = await invite(s, user, body);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as {
    id: string;
    email: string;
    role: string;
    groupId: string | null;
    branchIds: string[];
  };
}

async function operatorIn(s: Ctx, user: { email: string }, body: { role?: string; groupId?: string | null; branchIds?: string[] }) {
  const membership = await inviteOk(s, user, { role: body.role ?? "OPERATOR", ...body });
  const login = await loginUser(user.email, s.companyId);
  return {
    membership,
    login,
    api: makeApi(login.token, s.companyId),
  };
}

beforeAll(async () => {
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await app?.close();
});

describe("dimensions master CRUD", () => {
  it("branches: create, duplicate 409, update, list, validation", async () => {
    const s = await setup();
    const b1 = await createBranch(s, "Cabang A", { phone: "0811", address: "Jl. A" });
    expect(b1.name).toBe("Cabang A");
    const b2 = await createBranch(s, "Cabang B");

    const dup = await s.api("/branches", { body: { name: "Cabang A" } });
    expect(dup.status).toBe(409);
    expect(dup.body.message).toBe("Branch already exists");

    const noName = await s.api("/branches", { body: { name: "   " } });
    expect(noName.status).toBe(400);

    const upd = await s.api(`/branches/${b1.id}`, {
      method: "PUT",
      body: { name: "Cabang A2", phone: "0812", address: "Jl. B", isActive: false },
    });
    expect(upd.status).toBe(200);
    expect(upd.body).toMatchObject({
      name: "Cabang A2",
      phone: "0812",
      address: "Jl. B",
      isActive: false,
    });

    const dupUpdate = await s.api(`/branches/${b1.id}`, {
      method: "PUT",
      body: { name: "Cabang B" },
    });
    expect(dupUpdate.status).toBe(409);

    const list = await s.api("/branches");
    expect(list.status).toBe(200);
    expect(list.body.data.map((x: any) => x.name)).toEqual(["Cabang A2", "Cabang B"]);

    const missing = await s.api(`/branches/${randomUUID()}`, {
      method: "PUT",
      body: { name: "X" },
    });
    expect(missing.status).toBe(404);
    expect(missing.body.message).toBe("Branch not found");
    expect(b2.id).toBeTruthy();
  });

  it("departments: parent link, self/cycle 400, children 409, duplicate 409", async () => {
    const s = await setup();
    const parent = await s.api("/departments", { body: { name: "Divisi A", description: "Induk" } });
    expect(parent.status).toBe(201);
    const child = await s.api("/departments", {
      body: { name: "Divisi B", parentId: parent.body.id },
    });
    expect(child.status).toBe(201);
    expect(child.body.parentId).toBe(parent.body.id);

    const dup = await s.api("/departments", { body: { name: "Divisi A" } });
    expect(dup.status).toBe(409);
    expect(dup.body.message).toBe("Department already exists");

    const self = await s.api(`/departments/${child.body.id}`, {
      method: "PUT",
      body: { parentId: child.body.id },
    });
    expect(self.status).toBe(400);
    expect(self.body.message).toBe("Parent cannot be itself");

    const cycle = await s.api(`/departments/${parent.body.id}`, {
      method: "PUT",
      body: { parentId: child.body.id },
    });
    expect(cycle.status).toBe(400);
    expect(cycle.body.message).toBe("Parent cycle detected");

    const badParent = await s.api(`/departments/${child.body.id}`, {
      method: "PUT",
      body: { parentId: randomUUID() },
    });
    expect(badParent.status).toBe(400);
    expect(badParent.body.message).toBe("Parent not found");

    const delParent = await s.api(`/departments/${parent.body.id}`, { method: "DELETE" });
    expect(delParent.status).toBe(409);
    expect(delParent.body.message).toBe("Department has children");

    const upd = await s.api(`/departments/${child.body.id}`, {
      method: "PUT",
      body: { name: "Divisi B2", description: "Anak", parentId: null },
    });
    expect(upd.status).toBe(200);
    expect(upd.body).toMatchObject({ name: "Divisi B2", parentId: null, description: "Anak" });

    const del = await s.api(`/departments/${child.body.id}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ deleted: true });
    const missing = await s.api(`/departments/${child.body.id}`, { method: "DELETE" });
    expect(missing.status).toBe(404);
  });

  it("projects: full fields, duplicate 409, parent cycle 400, children 409", async () => {
    const s = await setup();
    const p1 = await s.api("/projects", {
      body: {
        name: "Proyek A",
        description: "Gedung",
        contractNo: "K-001",
        contactName: "Budi",
        managerName: "Andi",
        startDate: "2026-01-01",
        endDate: "2026-12-31",
        completionPct: "25.5",
        customerName: "PT Klien",
        address: "Jakarta",
      },
    });
    expect(p1.status, JSON.stringify(p1.body)).toBe(201);
    expect(p1.body).toMatchObject({
      name: "Proyek A",
      contractNo: "K-001",
      contactName: "Budi",
      managerName: "Andi",
      startDate: "2026-01-01",
      endDate: "2026-12-31",
      completionPct: "25.5000",
      customerName: "PT Klien",
      address: "Jakarta",
      isActive: true,
    });

    const p2 = await s.api("/projects", {
      body: { name: "Proyek B", parentId: p1.body.id },
    });
    expect(p2.status).toBe(201);

    const dup = await s.api("/projects", { body: { name: "Proyek A" } });
    expect(dup.status).toBe(409);
    expect(dup.body.message).toBe("Project already exists");

    const badDate = await s.api("/projects", {
      body: { name: "Proyek C", startDate: "2026-05-01", endDate: "2026-04-01" },
    });
    expect(badDate.status).toBe(400);
    expect(badDate.body.message).toBe("endDate before startDate");

    const cycle = await s.api(`/projects/${p1.body.id}`, {
      method: "PUT",
      body: { parentId: p2.body.id },
    });
    expect(cycle.status).toBe(400);
    expect(cycle.body.message).toBe("Parent cycle detected");

    const delParent = await s.api(`/projects/${p1.body.id}`, { method: "DELETE" });
    expect(delParent.status).toBe(409);
    expect(delParent.body.message).toBe("Project has children");

    const upd = await s.api(`/projects/${p2.body.id}`, {
      method: "PUT",
      body: { completionPct: "100", isActive: false },
    });
    expect(upd.status).toBe(200);
    expect(upd.body.completionPct).toBe("100.0000");
    expect(upd.body.isActive).toBe(false);

    const list = await s.api("/projects");
    expect(list.body.data.length).toBe(2);
  });
});

describe("journal dimensions", () => {
  it("persists branch/department/project, validates ids, blocks delete in use, reverses with dimensions", async () => {
    const s = await setup();
    const branch = await createBranch(s, "Cabang Utama");
    const dept = await s.api("/departments", { body: { name: "Keuangan" } });
    const project = await s.api("/projects", { body: { name: "Proyek X" } });
    const dims = {
      branchId: branch.id,
      departmentId: dept.body.id,
      projectId: project.body.id,
    };

    const posted = await postJournal(s, "2026-01-10", journalLines(s, "100000", dims));
    expect(posted.status, JSON.stringify(posted.body)).toBe(201);
    const journalId = posted.body.id as string;

    const detail = await s.api(`/journals/${journalId}`);
    expect(detail.status).toBe(200);
    for (const line of detail.body.lines) {
      expect(line.branchId).toBe(branch.id);
      expect(line.departmentId).toBe(dept.body.id);
      expect(line.projectId).toBe(project.body.id);
    }

    const delBranch = await s.api(`/branches/${branch.id}`, { method: "DELETE" });
    expect(delBranch.status).toBe(409);
    expect(delBranch.body.message).toBe("Branch is in use");
    const delDept = await s.api(`/departments/${dept.body.id}`, { method: "DELETE" });
    expect(delDept.status).toBe(409);
    expect(delDept.body.message).toBe("Department is in use");
    const delProject = await s.api(`/projects/${project.body.id}`, { method: "DELETE" });
    expect(delProject.status).toBe(409);
    expect(delProject.body.message).toBe("Project is in use");

    const badBranch = await postJournal(s, "2026-01-11", journalLines(s, "1000", { branchId: randomUUID() }));
    expect(badBranch.status).toBe(400);
    expect(badBranch.body.message).toBe("Branch not found");
    const badDept = await postJournal(s, "2026-01-11", journalLines(s, "1000", { departmentId: randomUUID() }));
    expect(badDept.status).toBe(400);
    expect(badDept.body.message).toBe("Department not found");
    const badProject = await postJournal(s, "2026-01-11", journalLines(s, "1000", { projectId: randomUUID() }));
    expect(badProject.status).toBe(400);
    expect(badProject.body.message).toBe("Project not found");

    const other = await setup();
    const otherBranch = await createBranch(other, "Cabang Lain");
    const crossCompany = await postJournal(
      s,
      "2026-01-12",
      journalLines(s, "1000", { branchId: otherBranch.id }),
    );
    expect(crossCompany.status).toBe(400);
    expect(crossCompany.body.message).toBe("Branch not found");

    const rev = await s.api(`/journals/${journalId}/reverse`, { body: {} });
    expect(rev.status, JSON.stringify(rev.body)).toBe(201);
    const revDetail = await s.api(`/journals/${rev.body.id}`);
    expect(revDetail.status).toBe(200);
    expect(revDetail.body.lines.length).toBe(2);
    for (const line of revDetail.body.lines) {
      expect(line.branchId).toBe(branch.id);
      expect(line.departmentId).toBe(dept.body.id);
      expect(line.projectId).toBe(project.body.id);
    }

    const orig = await s.api(`/journals/${journalId}`);
    expect(orig.body.status).toBe("VOID");

    const db = await getDb();
    const rows = await db.query<{ branch_id: string; department_id: string; project_id: string }>(
      `SELECT branch_id, department_id, project_id FROM journal_lines WHERE journal_id = $1`,
      [rev.body.id],
    );
    expect(rows.rows.length).toBe(2);
    expect(rows.rows[0]).toEqual({
      branch_id: branch.id,
      department_id: dept.body.id,
      project_id: project.body.id,
    });
  });
});

describe("dimension reports and report filters", () => {
  async function setupReportData() {
    const s = await setup();
    const br1 = await createBranch(s, "Cabang 1");
    const br2 = await createBranch(s, "Cabang 2");
    const d1 = await s.api("/departments", { body: { name: "Dept 1" } });
    const d2 = await s.api("/departments", { body: { name: "Dept 2" } });
    const p1 = await s.api("/projects", { body: { name: "Proyek 1" } });
    const dims1 = { branchId: br1.id, departmentId: d1.body.id, projectId: p1.body.id };
    const dims2 = { branchId: br1.id, departmentId: d2.body.id };
    const dimsB2 = { branchId: br2.id };

    const lines = async (
      date: string,
      debitCode: string,
      creditCode: string,
      amount: string,
      dims: Record<string, unknown> | null,
    ) => {
      const r = await postJournal(
        s,
        date,
        [
          { accountId: s.acc(debitCode), debit: amount, ...(dims ?? {}) },
          { accountId: s.acc(creditCode), credit: amount, ...(dims ?? {}) },
        ],
        "",
      );
      expect(r.status, JSON.stringify(r.body)).toBe(201);
    };

    await lines("2026-01-05", "1110", "4100", "100000", dims1);
    await lines("2026-01-06", "6100", "1110", "20000", dims1);
    await lines("2026-01-07", "5100", "1110", "5000", dims1);
    await lines("2026-01-08", "1110", "4100", "40000", dims2);
    await lines("2026-01-09", "1110", "4100", "50000", dimsB2);
    await lines("2026-01-10", "6100", "1110", "10000", dimsB2);
    await lines("2026-01-11", "1110", "4100", "30000", null);
    await lines("2026-01-12", "6100", "1110", "5000", null);
    await lines("2026-02-05", "1110", "4100", "70000", dims1);

    return { s, br1, br2, d1, d2, p1 };
  }

  it("profit-loss-by-dimension computes per branch rows plus (Tanpa dimensi)", async () => {
    const { s, br1, br2 } = await setupReportData();
    const r = await s.api(
      "/reports/profit-loss-by-dimension?dimension=branch&from=2026-01-01&to=2026-01-31",
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.dimension).toBe("branch");
    expect(r.body.rows.length).toBe(3);
    const row1 = r.body.rows.find((x: any) => x.dimensionId === br1.id);
    expect(row1).toEqual({
      dimensionId: br1.id,
      dimensionName: "Cabang 1",
      revenue: "140000.0000",
      cogs: "5000.0000",
      expenses: "20000.0000",
      grossProfit: "135000.0000",
      netProfit: "115000.0000",
    });
    const row2 = r.body.rows.find((x: any) => x.dimensionId === br2.id);
    expect(row2).toEqual({
      dimensionId: br2.id,
      dimensionName: "Cabang 2",
      revenue: "50000.0000",
      cogs: "0.0000",
      expenses: "10000.0000",
      grossProfit: "50000.0000",
      netProfit: "40000.0000",
    });
    const none = r.body.rows.find((x: any) => x.dimensionId === null);
    expect(none).toEqual({
      dimensionId: null,
      dimensionName: "(Tanpa dimensi)",
      revenue: "30000.0000",
      cogs: "0.0000",
      expenses: "5000.0000",
      grossProfit: "30000.0000",
      netProfit: "25000.0000",
    });
    expect(r.body.totals).toEqual({
      revenue: "220000.0000",
      cogs: "5000.0000",
      expenses: "35000.0000",
      grossProfit: "215000.0000",
      netProfit: "180000.0000",
    });

    const bad = await s.api("/reports/profit-loss-by-dimension?dimension=foo");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Invalid dimension");
  });

  it("profit-loss-by-dimension supports department and project dimensions", async () => {
    const { s, d1, d2, p1 } = await setupReportData();
    const dep = await s.api(
      "/reports/profit-loss-by-dimension?dimension=department&from=2026-01-01&to=2026-01-31",
    );
    expect(dep.status, JSON.stringify(dep.body)).toBe(200);
    expect(dep.body.rows.length).toBe(3);
    expect(dep.body.rows.find((x: any) => x.dimensionId === d1.body.id)).toMatchObject({
      revenue: "100000.0000",
      cogs: "5000.0000",
      expenses: "20000.0000",
      netProfit: "75000.0000",
    });
    expect(dep.body.rows.find((x: any) => x.dimensionId === d2.body.id)).toMatchObject({
      revenue: "40000.0000",
      cogs: "0.0000",
      expenses: "0.0000",
      netProfit: "40000.0000",
    });
    expect(dep.body.rows.find((x: any) => x.dimensionId === null)).toMatchObject({
      dimensionName: "(Tanpa dimensi)",
      revenue: "80000.0000",
      expenses: "15000.0000",
      netProfit: "65000.0000",
    });

    const proj = await s.api(
      "/reports/profit-loss-by-dimension?dimension=project&from=2026-01-01&to=2026-01-31",
    );
    expect(proj.status).toBe(200);
    expect(proj.body.rows.find((x: any) => x.dimensionId === p1.body.id)).toEqual({
      dimensionId: p1.body.id,
      dimensionName: "Proyek 1",
      revenue: "100000.0000",
      cogs: "5000.0000",
      expenses: "20000.0000",
      grossProfit: "95000.0000",
      netProfit: "75000.0000",
    });
  });

  it("balance-by-dimension computes debit/credit movement per bucket", async () => {
    const { s, br1, br2 } = await setupReportData();
    const r = await s.api(
      "/reports/balance-by-dimension?dimension=branch&from=2026-01-01&to=2026-01-31",
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.rows.length).toBe(3);
    expect(r.body.rows.find((x: any) => x.dimensionId === br1.id)).toEqual({
      dimensionId: br1.id,
      dimensionName: "Cabang 1",
      totalDebit: "165000.0000",
      totalCredit: "165000.0000",
      net: "0.0000",
    });
    expect(r.body.rows.find((x: any) => x.dimensionId === br2.id)).toEqual({
      dimensionId: br2.id,
      dimensionName: "Cabang 2",
      totalDebit: "60000.0000",
      totalCredit: "60000.0000",
      net: "0.0000",
    });
    expect(r.body.rows.find((x: any) => x.dimensionId === null)).toEqual({
      dimensionId: null,
      dimensionName: "(Tanpa dimensi)",
      totalDebit: "35000.0000",
      totalCredit: "35000.0000",
      net: "0.0000",
    });
    const bad = await s.api("/reports/balance-by-dimension?dimension=region");
    expect(bad.status).toBe(400);
  });

  it("income-statement, balance-sheet and trial-balance filter by dimensions (AND, null excluded)", async () => {
    const { s, br1, br2, d1 } = await setupReportData();
    const q = "from=2026-01-01&to=2026-01-31";

    const all = await s.api(`/reports/income-statement?${q}`);
    expect(all.status).toBe(200);
    expect(all.body.revenue).toBe("220000.0000");
    expect(all.body.expense).toBe("40000.0000");
    expect(all.body.netIncome).toBe("180000.0000");

    const br1Is = await s.api(`/reports/income-statement?${q}&branchId=${br1.id}`);
    expect(br1Is.status).toBe(200);
    expect(br1Is.body.revenue).toBe("140000.0000");
    expect(br1Is.body.expense).toBe("25000.0000");
    expect(br1Is.body.netIncome).toBe("115000.0000");

    const br1d1 = await s.api(
      `/reports/income-statement?${q}&branchId=${br1.id}&departmentId=${d1.body.id}`,
    );
    expect(br1d1.status).toBe(200);
    expect(br1d1.body.revenue).toBe("100000.0000");
    expect(br1d1.body.expense).toBe("25000.0000");
    expect(br1d1.body.netIncome).toBe("75000.0000");

    const noMatch = await s.api(
      `/reports/income-statement?${q}&branchId=${br2.id}&departmentId=${d1.body.id}`,
    );
    expect(noMatch.status).toBe(200);
    expect(noMatch.body.revenue).toBe("0.0000");
    expect(noMatch.body.expense).toBe("0.0000");
    expect(noMatch.body.netIncome).toBe("0.0000");

    const tbAll = await s.api(`/reports/trial-balance?asOf=2026-01-31`);
    const tbBr1 = await s.api(`/reports/trial-balance?asOf=2026-01-31&branchId=${br1.id}`);
    expect(tbBr1.status).toBe(200);
    expect(tbBr1.body.balanced).toBe(true);
    const cashLine = tbBr1.body.lines.find((l: any) => l.code === "1110");
    expect(cashLine.balance).toBe("115000.0000");
    const revLine = tbBr1.body.lines.find((l: any) => l.code === "4100");
    expect(revLine.balance).toBe("-140000.0000");
    expect(tbAll.body.balanced).toBe(true);
    expect(tbAll.body.totalDebit).toBe("220000.0000");

    const bsBr1 = await s.api(`/reports/balance-sheet?asOf=2026-01-31&branchId=${br1.id}`);
    expect(bsBr1.status).toBe(200);
    expect(bsBr1.body.assets).toBe("115000.0000");
    expect(bsBr1.body.retainedEarnings).toBe("115000.0000");
    expect(bsBr1.body.balanced).toBe(true);

    const badFilter = await s.api(`/reports/income-statement?${q}&branchId=not-a-uuid`);
    expect(badFilter.status).toBe(400);
  });
});

describe("access groups and operator permissions", () => {
  it("group permissions gate operator writes and reads; OWNER bypasses", async () => {
    const s = await setup();
    const group = await createGroup(s, "Sales Only");
    const perms0 = await s.api(`/access-groups/${group.id}/permissions`);
    expect(perms0.status).toBe(200);
    expect(perms0.body.permissions.sales).toBe(false);
    expect(perms0.body.permissions.journals).toBe(false);
    expect(Object.keys(perms0.body.permissions).length).toBe(18);

    const set = await setPermissions(s, group.id, { sales: true });
    expect(set.permissions.sales).toBe(true);
    expect(set.permissions.journals).toBe(false);
    expect(set.permissions.reports).toBe(false);

    const badKey = await s.api(`/access-groups/${group.id}/permissions`, {
      method: "PUT",
      body: { permissions: { bogus: true } },
    });
    expect(badKey.status).toBe(400);
    expect(badKey.body.message).toBe("Invalid permission: bogus");

    const opUser = await registerUser("op");
    const op = await operatorIn(s, opUser, { groupId: group.id });
    expect(op.login.role).toBe("OPERATOR");
    const me = await op.api("/auth/me");
    expect(me.status).toBe(200);
    expect(me.body.role).toBe("OPERATOR");
    expect(me.body.groupId).toBe(group.id);

    const so = await op.api("/sales-orders", {
      body: {
        date: "2026-02-10",
        customerName: "Pelanggan",
        lines: [{ description: "Barang", qty: "1", unitPrice: "100" }],
      },
    });
    expect(so.status, JSON.stringify(so.body)).toBe(201);
    const listSo = await op.api("/sales-orders");
    expect(listSo.status).toBe(200);

    const journal = await postJournal(op, "2026-02-10", journalLines(s, "1000"));
    expect(journal.status).toBe(403);
    expect(journal.body.message).toBe("Forbidden: no journals permission for operator");
    const listJournals = await op.api("/journals");
    expect(listJournals.status).toBe(403);
    const reports = await op.api("/reports/income-statement");
    expect(reports.status).toBe(403);

    const opNoGroupUser = await registerUser("op2");
    const opNoGroup = await operatorIn(s, opNoGroupUser, { groupId: null });
    expect(opNoGroup.membership.groupId).toBeNull();
    const soNoGroup = await opNoGroup.api("/sales-orders", {
      body: {
        date: "2026-02-10",
        customerName: "Pelanggan",
        lines: [{ description: "Barang", qty: "1", unitPrice: "100" }],
      },
    });
    expect(soNoGroup.status).toBe(403);
    expect(soNoGroup.body.message).toBe("Forbidden: no sales permission for operator");

    const ownerJournal = await postJournal(s, "2026-02-10", journalLines(s, "5000"));
    expect(ownerJournal.status).toBe(201);
    const ownerSo = await s.api("/sales-orders", {
      body: {
        date: "2026-02-10",
        customerName: "Pelanggan Owner",
        lines: [{ description: "Barang", qty: "1", unitPrice: "100" }],
      },
    });
    expect(ownerSo.status).toBe(201);
  });

  it("operator branch scoping restricts journal branchId but allows unassigned", async () => {
    const s = await setup();
    const br1 = await createBranch(s, "Cabang 1");
    const br2 = await createBranch(s, "Cabang 2");
    const group = await createGroup(s, "Journal Maker");
    await setPermissions(s, group.id, { journals: true });

    const opUser = await registerUser("scoped");
    const op = await operatorIn(s, opUser, {
      groupId: group.id,
      branchIds: [br1.id],
    });
    expect(op.membership.branchIds).toEqual([br1.id]);

    const denied = await postJournal(
      op,
      "2026-02-10",
      journalLines(s, "1000", { branchId: br2.id }),
    );
    expect(denied.status).toBe(403);
    expect(denied.body.message).toBe("Forbidden: branch not assigned to operator");

    const allowed = await postJournal(
      op,
      "2026-02-10",
      journalLines(s, "1000", { branchId: br1.id }),
    );
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(201);

    const unassigned = await postJournal(op, "2026-02-10", journalLines(s, "500"));
    expect(unassigned.status, JSON.stringify(unassigned.body)).toBe(201);

    const replaced = await s.api(`/companies/${s.companyId}/users/${opUser.userId}`, {
      method: "PUT",
      body: { branchIds: [br2.id] },
    });
    expect(replaced.status).toBe(200);
    expect(replaced.body.branchIds).toEqual([br2.id]);

    const nowDenied = await postJournal(
      op,
      "2026-02-10",
      journalLines(s, "1000", { branchId: br1.id }),
    );
    expect(nowDenied.status).toBe(403);
    const nowAllowed = await postJournal(
      op,
      "2026-02-10",
      journalLines(s, "1000", { branchId: br2.id }),
    );
    expect(nowAllowed.status).toBe(201);
  });

  it("operator budget limit blocks over-budget journals unless group allows over budget", async () => {
    const s = await setup();
    const group = await createGroup(s, "Budgeted");
    await setPermissions(s, group.id, { journals: true });

    const budget = await s.api("/budgets", {
      body: { accountId: s.acc("6100"), period: "2026-01", amount: "10000" },
    });
    expect(budget.status, JSON.stringify(budget.body)).toBe(201);

    const opUser = await registerUser("budget-op");
    const op = await operatorIn(s, opUser, { groupId: group.id });

    const first = await postJournal(op, "2026-01-10", [
      { accountId: s.acc("6100"), debit: "6000" },
      { accountId: s.acc("1110"), credit: "6000" },
    ]);
    expect(first.status, JSON.stringify(first.body)).toBe(201);

    const over = await postJournal(op, "2026-01-11", [
      { accountId: s.acc("6100"), debit: "6000" },
      { accountId: s.acc("1110"), credit: "6000" },
    ]);
    expect(over.status).toBe(403);
    expect(over.body.message).toContain("budget exceeded");

    const secondPeriod = await postJournal(op, "2026-02-10", [
      { accountId: s.acc("6100"), debit: "6000" },
      { accountId: s.acc("1110"), credit: "6000" },
    ]);
    expect(secondPeriod.status, JSON.stringify(secondPeriod.body)).toBe(201);

    const upd = await s.api(`/access-groups/${group.id}`, {
      method: "PUT",
      body: { allowOverBudget: true },
    });
    expect(upd.status).toBe(200);
    expect(upd.body.allowOverBudget).toBe(true);

    const allowedOver = await postJournal(op, "2026-01-12", [
      { accountId: s.acc("6100"), debit: "6000" },
      { accountId: s.acc("1110"), credit: "6000" },
    ]);
    expect(allowedOver.status, JSON.stringify(allowedOver.body)).toBe(201);
  });
});

describe("company users and roles", () => {
  it("admin adds OPERATOR, cannot change own role, last OWNER protected", async () => {
    const s = await setup();
    const adminUser = await registerUser("admin");
    const opUser = await registerUser("staff");

    const adminMembership = await inviteOk(s, adminUser, { role: "ADMIN" });
    expect(adminMembership.role).toBe("ADMIN");
    const adminLogin = await loginUser(adminUser.email, s.companyId);
    expect(adminLogin.role).toBe("ADMIN");
    const adminApi = makeApi(adminLogin.token, s.companyId);

    const group = await createGroup(s, "Ops");
    await setPermissions(s, group.id, { sales: true });

    const created = await adminApi(`/companies/${s.companyId}/users`, {
      body: { email: opUser.email, role: "OPERATOR", groupId: group.id, branchIds: [] },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({
      id: opUser.userId,
      email: opUser.email,
      role: "OPERATOR",
      groupId: group.id,
      branchIds: [],
    });

    const users = await adminApi(`/companies/${s.companyId}/users`);
    expect(users.status).toBe(200);
    expect(users.body.data.length).toBe(3);
    expect(users.body.data.map((x: any) => x.role).sort()).toEqual(["ADMIN", "OPERATOR", "OWNER"]);

    const duplicate = await adminApi(`/companies/${s.companyId}/users`, {
      body: { email: opUser.email, role: "OPERATOR" },
    });
    expect(duplicate.status).toBe(409);
    const unknownUser = await adminApi(`/companies/${s.companyId}/users`, {
      body: { email: `nobody${randomUUID()}@example.com`, role: "OPERATOR" },
    });
    expect(unknownUser.status).toBe(404);
    expect(unknownUser.body.message).toBe("User not registered");
    const invalidRole = await adminApi(`/companies/${s.companyId}/users`, {
      body: { email: (await registerUser("x")).email, role: "OWNER" },
    });
    expect(invalidRole.status).toBe(400);

    const opLogin = await loginUser(opUser.email, s.companyId);
    const opApi = makeApi(opLogin.token, s.companyId);
    const forbiddenList = await opApi(`/companies/${s.companyId}/users`);
    expect(forbiddenList.status).toBe(403);

    const selfRole = await adminApi(`/companies/${s.companyId}/users/${adminUser.userId}`, {
      method: "PUT",
      body: { role: "VIEWER" },
    });
    expect(selfRole.status).toBe(400);
    expect(selfRole.body.message).toBe("Cannot change own role");

    const demoteLast = await adminApi(`/companies/${s.companyId}/users/${s.userId}`, {
      method: "PUT",
      body: { role: "VIEWER" },
    });
    expect(demoteLast.status).toBe(409);
    expect(demoteLast.body.message).toBe("Cannot demote the last owner");

    const removeLast = await adminApi(`/companies/${s.companyId}/users/${s.userId}`, {
      method: "DELETE",
    });
    expect(removeLast.status).toBe(409);
    expect(removeLast.body.message).toBe("Cannot remove the last owner");

    const deleteGroupWithMember = await adminApi(`/access-groups/${group.id}`, {
      method: "DELETE",
    });
    expect(deleteGroupWithMember.status).toBe(409);
    expect(deleteGroupWithMember.body.message).toBe("Access group has members");

    const removeOp = await adminApi(`/companies/${s.companyId}/users/${opUser.userId}`, {
      method: "DELETE",
    });
    expect(removeOp.status).toBe(200);
    expect(removeOp.body).toEqual({ deleted: true });
    const after = await adminApi(`/companies/${s.companyId}/users`);
    expect(after.body.data.length).toBe(2);

    const deleteGroup = await adminApi(`/access-groups/${group.id}`, { method: "DELETE" });
    expect(deleteGroup.status).toBe(200);
    expect(deleteGroup.body).toEqual({ deleted: true });
  });
});

describe("approval flow", () => {
  it("gates operator journals, approve posts with dimensions, reject and batch paths", async () => {
    const s = await setup();
    const branch = await createBranch(s, "Cabang Approval");
    const dept = await s.api("/departments", { body: { name: "Dept Approval" } });
    const project = await s.api("/projects", { body: { name: "Proyek Approval" } });
    const group = await createGroup(s, "Journal Operators");
    await setPermissions(s, group.id, { journals: true });

    const opUser = await registerUser("approver-op");
    const op = await operatorIn(s, opUser, {
      groupId: group.id,
      branchIds: [branch.id],
    });

    const initialSetting = await s.api("/approval-setting");
    expect(initialSetting.status).toBe(200);
    expect(initialSetting.body.enabled).toBe(false);

    const opSet = await op.api("/approval-setting", {
      method: "PUT",
      body: { enabled: true },
    });
    expect(opSet.status).toBe(403);
    const setOn = await s.api("/approval-setting", {
      method: "PUT",
      body: { enabled: true },
    });
    expect(setOn.status, JSON.stringify(setOn.body)).toBe(200);
    expect(setOn.body.enabled).toBe(true);

    const ownerJournal = await postJournal(
      s,
      "2026-03-01",
      journalLines(s, "1000", { branchId: branch.id }),
      "Owner direct",
    );
    expect(ownerJournal.status).toBe(201);
    expect(ownerJournal.body.id).toBeTruthy();
    expect(ownerJournal.body.number).toMatch(/^JV-/);
    expect(ownerJournal.body.status).not.toBe("PENDING");

    const tbBefore = await s.api("/reports/trial-balance?asOf=2026-03-31");
    expect(tbBefore.status).toBe(200);
    const totalBefore = tbBefore.body.totalDebit as string;

    const dims = {
      branchId: branch.id,
      departmentId: dept.body.id,
      projectId: project.body.id,
    };
    const request = await postJournal(
      op,
      "2026-03-05",
      journalLines(s, "50000", dims),
      "Operator request",
    );
    expect(request.status, JSON.stringify(request.body)).toBe(201);
    expect(request.body).toEqual({ approvalId: expect.any(String), status: "PENDING" });
    const approvalId = request.body.approvalId as string;

    const tbAfterRequest = await s.api("/reports/trial-balance?asOf=2026-03-31");
    expect(tbAfterRequest.body.totalDebit).toBe(totalBefore);
    const beforeJournal = await s.api(`/reports/income-statement?from=2026-03-01&to=2026-03-31`);
    expect(beforeJournal.body.revenue).toBe("1000.0000");

    const opList = await op.api("/approvals");
    expect(opList.status).toBe(200);
    expect(opList.body.data.length).toBe(1);
    expect(opList.body.data[0]).toMatchObject({
      id: approvalId,
      status: "PENDING",
      requestedBy: opUser.userId,
      requestedByEmail: opUser.email,
      entityType: "journal",
    });
    expect(opList.body.data[0].payload.lines[0]).toMatchObject(dims);
    const ownerList = await s.api("/approvals?status=PENDING");
    expect(ownerList.status).toBe(200);
    expect(ownerList.body.data.length).toBe(1);

    const detail = await op.api(`/approvals/${approvalId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.id).toBe(approvalId);

    const opApprove = await op.api(`/approvals/${approvalId}/approve`, { body: {} });
    expect(opApprove.status).toBe(403);
    const opReject = await op.api(`/approvals/${approvalId}/reject`, { body: {} });
    expect(opReject.status).toBe(403);

    const approved = await s.api(`/approvals/${approvalId}/approve`, {
      body: { note: "ok" },
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(201);
    expect(approved.body.status).toBe("APPROVED");
    expect(approved.body.decisionNote).toBe("ok");
    expect(approved.body.decidedBy).toBe(s.userId);
    expect(approved.body.decidedByEmail).toBe(s.email);
    expect(approved.body.journalId).toBeTruthy();
    expect(approved.body.decidedAt).toBeTruthy();

    const postedJournal = await s.api(`/journals/${approved.body.journalId}`);
    expect(postedJournal.status).toBe(200);
    expect(postedJournal.body.memo).toBe("Operator request");
    expect(postedJournal.body.lines.length).toBe(2);
    for (const line of postedJournal.body.lines) {
      expect(line.branchId).toBe(branch.id);
      expect(line.departmentId).toBe(dept.body.id);
      expect(line.projectId).toBe(project.body.id);
    }

    const plAfter = await s.api(`/reports/income-statement?from=2026-03-01&to=2026-03-31`);
    expect(plAfter.body.revenue).toBe("51000.0000");

    const reapprove = await s.api(`/approvals/${approvalId}/approve`, { body: {} });
    expect(reapprove.status).toBe(409);
    expect(reapprove.body.message).toBe("Approval request is not pending");

    const toReject = await postJournal(
      op,
      "2026-03-06",
      journalLines(s, "2000", { branchId: branch.id }),
      "Reject me",
    );
    expect(toReject.body.status).toBe("PENDING");
    const rejected = await s.api(`/approvals/${toReject.body.approvalId}/reject`, {
      body: { note: "Budget tidak cukup" },
    });
    expect(rejected.status, JSON.stringify(rejected.body)).toBe(201);
    expect(rejected.body.status).toBe("REJECTED");
    expect(rejected.body.decisionNote).toBe("Budget tidak cukup");
    expect(rejected.body.journalId).toBeNull();
    const plAfterReject = await s.api(`/reports/income-statement?from=2026-03-01&to=2026-03-31`);
    expect(plAfterReject.body.revenue).toBe("51000.0000");

    const p1 = await postJournal(
      op,
      "2026-03-07",
      journalLines(s, "3000", { branchId: branch.id }),
    );
    const p2 = await postJournal(
      op,
      "2026-03-08",
      journalLines(s, "4000", { branchId: branch.id }),
    );
    expect(p1.body.status).toBe("PENDING");
    expect(p2.body.status).toBe("PENDING");
    const missingId = randomUUID();
    const batch = await s.api("/approvals/batch-approve", {
      body: { ids: [p1.body.approvalId, approvalId, toReject.body.approvalId, p2.body.approvalId, missingId] },
    });
    expect(batch.status, JSON.stringify(batch.body)).toBe(201);
    expect(batch.body.approved).toBe(2);
    expect(batch.body.skipped).toBe(2);
    expect(batch.body.failures).toEqual([
      { id: missingId, message: "Approval request not found" },
    ]);
    const finalPl = await s.api(`/reports/income-statement?from=2026-03-01&to=2026-03-31`);
    expect(finalPl.body.revenue).toBe("58000.0000");

    const pending = await s.api("/approvals?status=PENDING");
    expect(pending.body.data).toEqual([]);
  });
});

describe("existing posting paths still work", () => {
  it("recurring and month-end internal postJournal calls work without dimension columns", async () => {
    const s = await setup();
    const sale = await postJournal(s, "2026-03-10", journalLines(s, "300000"));
    expect(sale.status, JSON.stringify(sale.body)).toBe(201);

    const rec = await s.api("/recurring-transactions", {
      body: {
        name: "Sewa Maret",
        frequency: "MONTHLY",
        startDate: "2026-03-15",
        lines: [
          { accountId: s.acc("6100"), debit: "50000" },
          { accountId: s.acc("1110"), credit: "50000" },
        ],
      },
    });
    expect(rec.status, JSON.stringify(rec.body)).toBe(201);

    const process = await s.api("/month-end/process", { body: { period: "2026-03" } });
    expect(process.status, JSON.stringify(process.body)).toBe(200);
    expect(process.body.ok).toBe(true);
    expect(process.body.closed).toBe(true);
    expect(process.body.steps.map((x: any) => x.name)).toEqual([
      "recurring",
      "depreciation",
      "fx",
      "manufacturing",
      "closing",
    ]);
    expect(process.body.steps.find((x: any) => x.name === "recurring").status).toBe("DONE");
    expect(process.body.steps.find((x: any) => x.name === "closing").status).toBe("DONE");

    const pl = await s.api("/reports/income-statement?from=2026-03-01&to=2026-03-31");
    expect(pl.status).toBe(200);
    expect(pl.body.revenue).toBe("300000.0000");
    expect(pl.body.expense).toBe("50000.0000");
    expect(pl.body.netIncome).toBe("250000.0000");

    const dir = await s.api("/reports/profit-loss-by-dimension?dimension=branch&from=2026-03-01&to=2026-03-31");
    expect(dir.status).toBe(200);
    expect(dir.body.rows.length).toBe(1);
    expect(dir.body.rows[0]).toMatchObject({
      dimensionId: null,
      dimensionName: "(Tanpa dimensi)",
      revenue: "300000.0000",
      expenses: "50000.0000",
      netProfit: "250000.0000",
    });
  });
});
