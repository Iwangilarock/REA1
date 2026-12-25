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
  return { status: res.status, body, text };
}

interface Ctx {
  token: string;
  companyId: string;
  userId: string;
  acc: (code: string) => string;
  api: (path: string, opts?: { body?: unknown; method?: string }) => Promise<{ status: number; body: any; text: string }>;
  warehouseId: string;
  itemId: string;
  itemCode: string;
}

async function baseSetup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `c${randomUUID()}@example.com`, password: "secret123", companyName: "Contractor Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const userId = reg.body.user.id as string;
  const accounts = await call("/api/v1/accounts", { token, companyId });
  const list = accounts.body.data as { id: string; code: string }[];
  const acc = (code: string) => {
    const a = list.find((x) => x.code === code);
    if (!a) throw new Error(`account ${code} missing`);
    return a.id;
  };
  const api = (path: string, opts: { body?: unknown; method?: string } = {}) =>
    call(`/api/v1${path}`, {
      token,
      companyId,
      body: opts.body,
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    });
  const wh = await api("/warehouses", { body: { name: "Gudang Utama" } });
  expect(wh.status, JSON.stringify(wh.body)).toBe(201);
  const warehouseId = wh.body.id as string;
  const itemCode = `MAT-${randomUUID().slice(0, 6)}`;
  const item = await api("/items", {
    body: { code: itemCode, name: "Semen", unit: "Sak", sellingPrice: "0" },
  });
  expect(item.status, JSON.stringify(item.body)).toBe(201);
  const itemId = item.body.id as string;
  const adj = await api("/item-adjustments", {
    body: { itemId, warehouseId, date: "2026-01-01", qty: "100", unitCost: "50000", memo: "Stok awal" },
  });
  expect(adj.status, JSON.stringify(adj.body)).toBe(201);
  return { token, companyId, userId, acc, api, warehouseId, itemId, itemCode };
}

interface ProjectCtx extends Ctx {
  projectId: string;
  groupId: string;
  item1Id: string;
  item2Id: string;
}

async function setupProject(): Promise<ProjectCtx> {
  const s = await baseSetup();
  const proj = await s.api("/contractor/projects", {
    body: {
      name: "Proyek Gedung A",
      description: "Pembangunan gedung",
      customerName: "PT Klien",
      contractNo: "K-001",
      contactName: "Andi",
      managerName: "Budi",
      startDate: "2026-01-01",
      endDate: "2026-06-30",
      address: "Jl. Proyek 1",
      warehouseId: s.warehouseId,
    },
  });
  expect(proj.status, JSON.stringify(proj.body)).toBe(201);
  const projectId = proj.body.id as string;
  const group = await s.api(`/contractor/projects/${projectId}/rab-groups`, {
    body: { code: "G1", name: "Pekerjaan Struktur", sortOrder: 1 },
  });
  expect(group.status, JSON.stringify(group.body)).toBe(201);
  const groupId = group.body.id as string;
  const item1 = await s.api(`/contractor/projects/${projectId}/rab-items`, {
    body: {
      groupId,
      name: "Bekisting",
      unit: "m2",
      volume: "20",
      unitCost: "100000",
      unitPrice: "200000",
    },
  });
  expect(item1.status, JSON.stringify(item1.body)).toBe(201);
  const item2 = await s.api(`/contractor/projects/${projectId}/rab-items`, {
    body: {
      groupId,
      name: "Pengecoran",
      unit: "m3",
      volume: "5",
      unitCost: "200000",
      unitPrice: "300000",
    },
  });
  expect(item2.status, JSON.stringify(item2.body)).toBe(201);
  return { ...s, projectId, groupId, item1Id: item1.body.id as string, item2Id: item2.body.id as string };
}

async function stockQty(itemId: string, warehouseId: string): Promise<string> {
  const db = await getDb();
  const r = await db.query<{ qty: string }>(
    `SELECT COALESCE(SUM(CASE WHEN type = 'OUT' THEN -qty ELSE qty END),0) AS qty
       FROM item_movements WHERE item_id = $1 AND warehouse_id = $2`,
    [itemId, warehouseId],
  );
  return r.rows[0].qty;
}

async function journalRows(journalId: string) {
  const db = await getDb();
  const r = await db.query<{
    code: string; debit: string; credit: string; project_id: string | null; type: string;
  }>(
    `SELECT a.code, jl.debit, jl.credit, jl.project_id, a.type
       FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
      WHERE jl.journal_id = $1 ORDER BY a.code`,
    [journalId],
  );
  return r.rows;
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

describe("contractor projects", () => {
  it("creates, lists, gets, updates, validates duplicate and deletes empty projects", async () => {
    const s = await baseSetup();
    const create = await s.api("/contractor/projects", {
      body: {
        name: "Proyek A",
        description: "Desc",
        customerName: "PT A",
        contractNo: "C-1",
        contactName: "Contact",
        managerName: "Manager",
        startDate: "2026-01-01",
        endDate: "2026-02-01",
        address: "Addr",
        warehouseId: s.warehouseId,
      },
    });
    expect(create.status, JSON.stringify(create.body)).toBe(201);
    expect(create.body).toMatchObject({
      name: "Proyek A",
      customerName: "PT A",
      warehouseId: s.warehouseId,
      contractorStatus: "ACTIVE",
      isContractor: true,
      progressPct: "0.0000",
      rabCost: "0.0000",
      rabPrice: "0.0000",
      materialCost: "0.0000",
      actualCost: "0.0000",
      profitEstimate: "0.0000",
    });
    const id = create.body.id as string;

    const dup = await s.api("/contractor/projects", { body: { name: "Proyek A" } });
    expect(dup.status).toBe(409);
    const noName = await s.api("/contractor/projects", { body: { name: "  " } });
    expect(noName.status).toBe(400);
    const badWh = await s.api("/contractor/projects", {
      body: { name: "Proyek Bad", warehouseId: randomUUID() },
    });
    expect(badWh.status).toBe(404);

    const list = await s.api("/contractor/projects");
    expect(list.status).toBe(200);
    expect(list.body.data.map((p: any) => p.name)).toContain("Proyek A");

    const detail = await s.api(`/contractor/projects/${id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.rab).toMatchObject({ projectId: id, groups: [], ungrouped: [] });
    expect(detail.body.summary.rabCost).toBe("0.0000");

    const upd = await s.api(`/contractor/projects/${id}`, {
      method: "PUT",
      body: { name: "Proyek A2", contractorStatus: "DONE", description: "Updated" },
    });
    expect(upd.status).toBe(200);
    expect(upd.body).toMatchObject({ name: "Proyek A2", contractorStatus: "DONE", description: "Updated" });

    const badStatus = await s.api(`/contractor/projects/${id}`, {
      method: "PUT",
      body: { contractorStatus: "BAD" },
    });
    expect(badStatus.status).toBe(400);

    const del = await s.api(`/contractor/projects/${id}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ deleted: true });
    const missing = await s.api(`/contractor/projects/${id}`);
    expect(missing.status).toBe(404);
  });

  it("returns 409 when deleting a project with contractor transactions", async () => {
    const s = await setupProject();
    const del = await s.api(`/contractor/projects/${s.projectId}`, { method: "DELETE" });
    expect(del.status).toBe(409);
    expect(del.body.message).toBe("Project has contractor transactions");
  });
});

describe("contractor RAB", () => {
  it("manages RAB groups and items with totals", async () => {
    const s = await setupProject();
    const rab = await s.api(`/contractor/projects/${s.projectId}/rab`);
    expect(rab.status, JSON.stringify(rab.body)).toBe(200);
    expect(rab.body.groups.length).toBe(1);
    expect(rab.body.groups[0].items.length).toBe(2);
    expect(rab.body.totals).toEqual({
      totalCost: "3000000.0000",
      totalPrice: "5500000.0000",
      progressPct: "0.0000",
    });
    const it1 = rab.body.groups[0].items.find((i: any) => i.id === s.item1Id);
    expect(it1).toMatchObject({
      volume: "20.0000",
      unitCost: "100000.0000",
      totalCost: "2000000.0000",
      unitPrice: "200000.0000",
      totalPrice: "4000000.0000",
      billable: true,
      billingType: "JASA",
    });

    const ungrouped = await s.api(`/contractor/projects/${s.projectId}/rab-items`, {
      body: { name: "Lain-lain", volume: "2", unitCost: "50000", unitPrice: "100000" },
    });
    expect(ungrouped.status, JSON.stringify(ungrouped.body)).toBe(201);
    expect(ungrouped.body.groupId).toBeNull();
    expect(ungrouped.body.totalCost).toBe("100000.0000");
    const rab2 = await s.api(`/contractor/projects/${s.projectId}/rab`);
    expect(rab2.body.ungrouped.length).toBe(1);
    expect(rab2.body.totals.totalCost).toBe("3100000.0000");

    const upd = await s.api(`/contractor/rab-items/${ungrouped.body.id}`, {
      method: "PUT",
      body: { volume: "4", unitPrice: "150000" },
    });
    expect(upd.status).toBe(200);
    expect(upd.body).toMatchObject({ totalCost: "200000.0000", totalPrice: "600000.0000" });

    const delItem = await s.api(`/contractor/rab-items/${ungrouped.body.id}`, { method: "DELETE" });
    expect(delItem.status).toBe(200);
    expect(delItem.body).toEqual({ deleted: true });

    const upd1 = await s.api(`/contractor/rab-items/${s.item1Id}`, {
      method: "PUT",
      body: { volume: "10" },
    });
    expect(upd1.status).toBe(200);
    expect(upd1.body).toMatchObject({ totalCost: "1000000.0000", totalPrice: "2000000.0000" });
    const back = await s.api(`/contractor/rab-items/${s.item1Id}`, {
      method: "PUT",
      body: { volume: "20" },
    });
    expect(back.body.totalCost).toBe("2000000.0000");

    const badVol = await s.api(`/contractor/projects/${s.projectId}/rab-items`, {
      body: { name: "Bad", volume: "0", unitCost: "10" },
    });
    expect(badVol.status).toBe(400);

    const delGroup = await s.api(`/contractor/rab-groups/${s.groupId}`, { method: "DELETE" });
    expect(delGroup.status).toBe(409);
    expect(delGroup.body.message).toBe("RAB group has items");

    const emptyGroup = await s.api(`/contractor/projects/${s.projectId}/rab-groups`, {
      body: { name: "Grup Kosong" },
    });
    expect(emptyGroup.status).toBe(201);
    const updGroup = await s.api(`/contractor/rab-groups/${emptyGroup.body.id}`, {
      method: "PUT",
      body: { name: "Grup Kosong 2", code: "G2", description: "D", sortOrder: 2 },
    });
    expect(updGroup.status).toBe(200);
    expect(updGroup.body).toMatchObject({ name: "Grup Kosong 2", code: "G2", sortOrder: 2 });
    const delEmpty = await s.api(`/contractor/rab-groups/${emptyGroup.body.id}`, { method: "DELETE" });
    expect(delEmpty.status).toBe(200);
  });
});

describe("contractor allocations and materials", () => {
  it("validates allocation and records USAGE/RETURN with stock and journal", async () => {
    const s = await setupProject();
    const alloc = await s.api(`/contractor/projects/${s.projectId}/allocations`, {
      body: { itemId: s.itemId, warehouseId: s.warehouseId, qty: "50", note: "Alokasi" },
    });
    expect(alloc.status, JSON.stringify(alloc.body)).toBe(201);
    expect(alloc.body).toMatchObject({
      projectId: s.projectId,
      itemId: s.itemId,
      qty: "50.0000",
      usedQty: "0.0000",
      remainingQty: "50.0000",
    });

    const listAlloc = await s.api(`/contractor/projects/${s.projectId}/allocations`);
    expect(listAlloc.status).toBe(200);
    expect(listAlloc.body.data.length).toBe(1);

    const overAlloc = await s.api(`/contractor/projects/${s.projectId}/materials`, {
      body: {
        date: "2026-01-10",
        type: "USAGE",
        warehouseId: s.warehouseId,
        lines: [{ itemId: s.itemId, qty: "60", rabItemId: s.item1Id }],
      },
    });
    expect(overAlloc.status).toBe(409);
    expect(overAlloc.body.message).toBe("Material usage exceeds project allocation");

    const insufficient = await s.api(`/contractor/projects/${s.projectId}/materials`, {
      body: {
        date: "2026-01-10",
        type: "USAGE",
        warehouseId: s.warehouseId,
        lines: [{ itemId: s.itemId, qty: "150", rabItemId: s.item1Id }],
      },
    });
    expect(insufficient.status).toBe(409);
    expect(insufficient.body.message).toBe(`Insufficient stock for ${s.itemCode}`);

    const usage = await s.api(`/contractor/projects/${s.projectId}/materials`, {
      body: {
        date: "2026-01-10",
        type: "USAGE",
        warehouseId: s.warehouseId,
        lines: [{ itemId: s.itemId, qty: "40", rabItemId: s.item1Id, description: "Pemakaian" }],
      },
    });
    expect(usage.status, JSON.stringify(usage.body)).toBe(201);
    expect(usage.body).toMatchObject({
      number: "CPM-000001",
      projectId: s.projectId,
      date: "2026-01-10",
      type: "USAGE",
      warehouseId: s.warehouseId,
      totalCost: "2000000.0000",
    });
    expect(usage.body.journalId).toBeTruthy();
    expect(usage.body.lines[0]).toMatchObject({
      itemId: s.itemId,
      itemCode: s.itemCode,
      rabItemId: s.item1Id,
      qty: "40.0000",
      unitCost: "50000.0000",
      totalCost: "2000000.0000",
    });

    const jRows = await journalRows(usage.body.journalId);
    expect(jRows.map((r) => r.code)).toEqual(["1300", "5100"]);
    const invLine = jRows.find((r) => r.code === "1300")!;
    const expLine = jRows.find((r) => r.code === "5100")!;
    expect(invLine.credit).toBe("2000000.0000");
    expect(expLine.debit).toBe("2000000.0000");
    expect(invLine.project_id).toBe(s.projectId);
    expect(expLine.project_id).toBe(s.projectId);
    expect(await stockQty(s.itemId, s.warehouseId)).toBe("60.0000");

    const db = await getDb();
    const mv = await db.query<{ type: string; ref_type: string; qty: string }>(
      `SELECT type, ref_type, qty FROM item_movements
        WHERE item_id = $1 AND ref_id = $2 ORDER BY created_at`,
      [s.itemId, usage.body.id],
    );
    expect(mv.rows).toEqual([{ type: "OUT", ref_type: "CMU", qty: "40.0000" }]);

    const matList = await s.api(`/contractor/projects/${s.projectId}/materials`);
    expect(matList.status).toBe(200);
    expect(matList.body.data.length).toBe(1);
    expect(matList.body.data[0].lines[0].itemCode).toBe(s.itemCode);

    const matDetail = await s.api(
      `/contractor/projects/${s.projectId}/materials/${usage.body.id}`,
    );
    expect(matDetail.status).toBe(200);
    expect(matDetail.body.number).toBe("CPM-000001");

    const summary1 = await s.api(`/contractor/projects/${s.projectId}/materials-summary`);
    expect(summary1.status).toBe(200);
    expect(summary1.body.data).toEqual([
      {
        itemId: s.itemId,
        itemCode: s.itemCode,
        itemName: "Semen",
        unit: "Sak",
        usedQty: "40.0000",
        usedCost: "2000000.0000",
      },
    ]);

    const delAllocUsed = await s.api(`/contractor/allocations/${alloc.body.id}`, {
      method: "DELETE",
    });
    expect(delAllocUsed.status).toBe(409);
    expect(delAllocUsed.body.message).toBe("Allocation already used");

    const ret = await s.api(`/contractor/projects/${s.projectId}/materials`, {
      body: {
        date: "2026-01-15",
        type: "RETURN",
        warehouseId: s.warehouseId,
        lines: [{ itemId: s.itemId, qty: "5", rabItemId: s.item1Id }],
      },
    });
    expect(ret.status, JSON.stringify(ret.body)).toBe(201);
    expect(ret.body.number).toBe("CPM-000002");
    expect(ret.body.totalCost).toBe("250000.0000");
    const retRows = await journalRows(ret.body.journalId);
    expect(retRows.find((r) => r.code === "1300")!.debit).toBe("250000.0000");
    expect(retRows.find((r) => r.code === "5100")!.credit).toBe("250000.0000");
    expect(await stockQty(s.itemId, s.warehouseId)).toBe("65.0000");

    const allocList = await s.api(`/contractor/projects/${s.projectId}/allocations`);
    expect(allocList.body.data[0]).toMatchObject({
      usedQty: "35.0000",
      remainingQty: "15.0000",
    });

    const detail = await s.api(`/contractor/projects/${s.projectId}`);
    expect(detail.body).toMatchObject({
      rabCost: "3000000.0000",
      rabPrice: "5500000.0000",
      materialCost: "1750000.0000",
      profitEstimate: "3750000.0000",
    });
  });

  it("allows deleting an unused allocation", async () => {
    const s = await setupProject();
    const alloc = await s.api(`/contractor/projects/${s.projectId}/allocations`, {
      body: { itemId: s.itemId, qty: "10" },
    });
    expect(alloc.status).toBe(201);
    const del = await s.api(`/contractor/allocations/${alloc.body.id}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ deleted: true });
  });
});

describe("contractor survey, closing, monitoring and reports", () => {
  it("updates progress via survey, closes project and computes reports and timeline", async () => {
    const s = await setupProject();
    const alloc = await s.api(`/contractor/projects/${s.projectId}/allocations`, {
      body: { itemId: s.itemId, warehouseId: s.warehouseId, qty: "50" },
    });
    expect(alloc.status).toBe(201);

    const usage = await s.api(`/contractor/projects/${s.projectId}/materials`, {
      body: {
        date: "2026-01-10",
        type: "USAGE",
        warehouseId: s.warehouseId,
        lines: [{ itemId: s.itemId, qty: "40", rabItemId: s.item1Id }],
      },
    });
    expect(usage.status, JSON.stringify(usage.body)).toBe(201);
    const ret = await s.api(`/contractor/projects/${s.projectId}/materials`, {
      body: {
        date: "2026-01-15",
        type: "RETURN",
        warehouseId: s.warehouseId,
        lines: [{ itemId: s.itemId, qty: "5", rabItemId: s.item1Id }],
      },
    });
    expect(ret.status, JSON.stringify(ret.body)).toBe(201);
    const revJournal = await s.api("/journals", {
      body: {
        date: "2026-02-10",
        memo: "Pendapatan proyek",
        lines: [
          { accountId: s.acc("1110"), debit: "5000000", projectId: s.projectId },
          { accountId: s.acc("4100"), credit: "5000000", projectId: s.projectId },
        ],
      },
    });
    expect(revJournal.status, JSON.stringify(revJournal.body)).toBe(201);

    const survey = await s.api(`/contractor/projects/${s.projectId}/surveys`, {
      body: {
        date: "2026-02-20",
        surveyor: "Budi",
        memo: "Survei 1",
        lines: [
          { rabItemId: s.item1Id, progressPct: "50" },
          { rabItemId: s.item2Id, progressPct: "100", progressVolume: "5" },
        ],
      },
    });
    expect(survey.status, JSON.stringify(survey.body)).toBe(201);
    expect(survey.body.number).toBe("CSV-000001");
    expect(survey.body.projectCompletionPct).toBe("63.6363");
    expect(survey.body.lines.length).toBe(2);
    const line1 = survey.body.lines.find((l: any) => l.rabItemId === s.item1Id);
    expect(line1).toMatchObject({ progressPct: "50.0000", progressVolume: "10.0000" });

    const badSurvey = await s.api(`/contractor/projects/${s.projectId}/surveys`, {
      body: { date: "2026-02-20", lines: [{ rabItemId: s.item1Id, progressPct: "150" }] },
    });
    expect(badSurvey.status).toBe(400);

    const surveys = await s.api(`/contractor/projects/${s.projectId}/surveys`);
    expect(surveys.status).toBe(200);
    expect(surveys.body.data.length).toBe(1);
    expect(surveys.body.data[0].lines[0].itemName).toBeTruthy();
    const surveyDetail = await s.api(`/contractor/surveys/${survey.body.id}`);
    expect(surveyDetail.status).toBe(200);
    expect(surveyDetail.body.number).toBe("CSV-000001");

    const rab = await s.api(`/contractor/projects/${s.projectId}/rab`);
    expect(rab.body.totals.progressPct).toBe("63.6363");

    const delSurveyItem = await s.api(`/contractor/rab-items/${s.item1Id}`, { method: "DELETE" });
    expect(delSurveyItem.status).toBe(409);
    expect(delSurveyItem.body.message).toBe("RAB item has survey records");

    const projectRow = await s.api(`/contractor/projects/${s.projectId}`);
    expect(projectRow.body.progressPct).toBe("63.6363");

    const monitoring = await s.api(`/contractor/projects/${s.projectId}/monitoring`);
    expect(monitoring.status, JSON.stringify(monitoring.body)).toBe(200);
    expect(monitoring.body).toMatchObject({
      rabCost: "3000000.0000",
      rabPrice: "5500000.0000",
      materialCost: "1750000.0000",
      actualCost: "1750000.0000",
      profitEstimate: "3750000.0000",
      completionPct: "63.6363",
      materialCount: 2,
      surveyCount: 1,
      allocationCount: 1,
      lastSurveyDate: "2026-02-20",
    });

    const missingPid = await s.api("/contractor/reports/rab-vs-actual");
    expect(missingPid.status).toBe(400);
    const rva = await s.api(`/contractor/reports/rab-vs-actual?projectId=${s.projectId}`);
    expect(rva.status, JSON.stringify(rva.body)).toBe(200);
    expect(rva.body).toMatchObject({
      projectId: s.projectId,
      projectName: "Proyek Gedung A",
      rabCost: "3000000.0000",
      rabPrice: "5500000.0000",
      actualMaterialCost: "1750000.0000",
      rabCostVariance: "1250000.0000",
    });
    expect(rva.body.groups.length).toBe(1);
    const rvaItem1 = rva.body.items.find((i: any) => i.id === s.item1Id);
    const rvaItem2 = rva.body.items.find((i: any) => i.id === s.item2Id);
    expect(rvaItem1).toMatchObject({
      budgetCost: "2000000.0000",
      budgetPrice: "4000000.0000",
      actualCost: "1750000.0000",
      variance: "250000.0000",
      actualPct: "87.5000",
      progressPct: "50.0000",
    });
    expect(rvaItem2).toMatchObject({
      budgetCost: "1000000.0000",
      actualCost: "0.0000",
      variance: "1000000.0000",
      actualPct: "0.0000",
      progressPct: "100.0000",
    });

    const missingPl = await s.api("/contractor/reports/profit-loss");
    expect(missingPl.status).toBe(400);
    const pl = await s.api(`/contractor/reports/profit-loss?projectId=${s.projectId}`);
    expect(pl.status, JSON.stringify(pl.body)).toBe(200);
    expect(pl.body).toMatchObject({
      projectId: s.projectId,
      projectName: "Proyek Gedung A",
      revenue: "5000000.0000",
      cost: "1750000.0000",
      grossProfit: "3250000.0000",
      netProfit: "3250000.0000",
    });
    expect(pl.body.byAccount.find((a: any) => a.code === "4100").amount).toBe("5000000.0000");
    expect(pl.body.byAccount.find((a: any) => a.code === "5100").amount).toBe("1750000.0000");

    const plFeb = await s.api(
      `/contractor/reports/profit-loss?projectId=${s.projectId}&from=2026-02-01&to=2026-02-28`,
    );
    expect(plFeb.status).toBe(200);
    expect(plFeb.body).toMatchObject({
      revenue: "5000000.0000",
      cost: "0.0000",
      netProfit: "5000000.0000",
    });

    const timeline = await s.api(`/contractor/projects/${s.projectId}/timeline`);
    expect(timeline.status).toBe(200);
    expect(Array.isArray(timeline.body)).toBe(true);
    const dates = timeline.body.map((e: any) => e.date);
    expect(dates).toEqual([...dates].sort());
    expect(timeline.body.some((e: any) => e.type === "MATERIAL" && e.description === "Pemakaian bahan CPM-000001" && e.amount === "2000000.0000")).toBe(true);
    expect(timeline.body.some((e: any) => e.type === "MATERIAL" && e.description === "Pengembalian bahan CPM-000002" && e.amount === "250000.0000")).toBe(true);
    expect(timeline.body.some((e: any) => e.type === "SURVEY" && e.description === "Survei CSV-000001 oleh Budi")).toBe(true);
    expect(timeline.body.some((e: any) => e.type === "JOURNAL" && e.description === "Pendapatan proyek" && e.amount === "5000000.0000")).toBe(true);

    const closing = await s.api(`/contractor/projects/${s.projectId}/closings`, {
      body: {
        date: "2026-03-01",
        memo: "Selesai",
        lines: [{ itemId: s.itemId, qty: "2" }],
      },
    });
    expect(closing.status, JSON.stringify(closing.body)).toBe(201);
    expect(closing.body.number).toBe("CCL-000001");
    expect(closing.body.totalCost).toBe("100000.0000");
    expect(closing.body.journalId).toBeTruthy();
    expect(closing.body.lines[0]).toMatchObject({
      itemId: s.itemId,
      warehouseId: s.warehouseId,
      qty: "2.0000",
      unitCost: "50000.0000",
      totalCost: "100000.0000",
    });
    const closeRows = await journalRows(closing.body.journalId);
    expect(closeRows.find((r) => r.code === "1300")!.debit).toBe("100000.0000");
    expect(closeRows.find((r) => r.code === "5100")!.credit).toBe("100000.0000");
    expect(closeRows.every((r) => r.project_id === s.projectId)).toBe(true);
    expect(await stockQty(s.itemId, s.warehouseId)).toBe("67.0000");

    const db = await getDb();
    const mv = await db.query<{ type: string; ref_type: string }>(
      `SELECT type, ref_type FROM item_movements WHERE ref_id = $1`,
      [closing.body.id],
    );
    expect(mv.rows).toEqual([{ type: "IN", ref_type: "CCL" }]);

    const closings = await s.api(`/contractor/projects/${s.projectId}/closings`);
    expect(closings.status).toBe(200);
    expect(closings.body.data.length).toBe(1);

    const doneProject = await s.api(`/contractor/projects/${s.projectId}`);
    expect(doneProject.body.contractorStatus).toBe("DONE");
  });

  it("closes a project with no material lines", async () => {
    const s = await setupProject();
    const closing = await s.api(`/contractor/projects/${s.projectId}/closings`, {
      body: { date: "2026-03-01", lines: [] },
    });
    expect(closing.status, JSON.stringify(closing.body)).toBe(201);
    expect(closing.body.totalCost).toBe("0.0000");
    expect(closing.body.journalId).toBeNull();
    const proj = await s.api(`/contractor/projects/${s.projectId}`);
    expect(proj.body.contractorStatus).toBe("DONE");
  });
});

describe("F26.4 RAB kustom, cetak RAB, proyek di faktur dan ringkasan proyek", () => {
  it("menghitung volume dari formula dan unitCost dari komponen biaya", async () => {
    const s = await setupProject();
    const item = await s.api(`/contractor/projects/${s.projectId}/rab-items`, {
      body: {
        groupId: s.groupId,
        name: "Beton K-300",
        unit: "m3",
        formula: "(2 + 3) * 4",
        materialCost: "60000",
        laborCost: "30000",
        overheadCost: "10000",
        unitPrice: "250000",
      },
    });
    expect(item.status, JSON.stringify(item.body)).toBe(201);
    expect(item.body).toMatchObject({
      volume: "20.0000",
      formula: "(2 + 3) * 4",
      unitCost: "100000.0000",
      totalCost: "2000000.0000",
      materialCost: "60000.0000",
      laborCost: "30000.0000",
      overheadCost: "10000.0000",
      totalPrice: "5000000.0000",
    });

    const upd = await s.api(`/contractor/rab-items/${item.body.id}`, {
      method: "PUT",
      body: { formula: "10 / 2", overheadCost: "20000" },
    });
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body).toMatchObject({
      volume: "5.0000",
      unitCost: "110000.0000",
      totalCost: "550000.0000",
      totalPrice: "1250000.0000",
    });

    const bad = await s.api(`/contractor/projects/${s.projectId}/rab-items`, {
      body: { groupId: s.groupId, name: "Bad", unit: "m2", formula: "2 +", unitPrice: "1" },
    });
    expect(bad.status).toBe(400);
    const divZero = await s.api(`/contractor/projects/${s.projectId}/rab-items`, {
      body: { groupId: s.groupId, name: "Bad", unit: "m2", formula: "4 / 0", unitPrice: "1" },
    });
    expect(divZero.status).toBe(400);
  });

  it("mencetak RAB sebagai HTML dan mengekspor CSV", async () => {
    const s = await setupProject();
    const print = await s.api(`/contractor/projects/${s.projectId}/rab/print`);
    expect(print.status).toBe(200);
    expect(print.text).toContain("RENCANA ANGGARAN BIAYA");
    expect(print.text).toContain("Proyek Gedung A");
    expect(print.text).toContain("Bekisting");
    expect(print.text).toContain("window.print()");

    const csv = await s.api(`/contractor/projects/${s.projectId}/rab/export`);
    expect(csv.status).toBe(200);
    expect(csv.text).toContain("Kelompok,Uraian,Satuan,Formula,Volume");
    expect(csv.text).toContain("Pekerjaan Struktur,Bekisting,m2");
    expect(csv.text).toContain("4000000.0000");
  });

  it("menandai faktur penjualan dengan proyek dan melaporkan ringkasan proyek", async () => {
    const s = await setupProject();
    const inv = await s.api("/sales-invoices", {
      body: {
        date: "2026-02-12",
        customerName: "PT Klien",
        projectId: s.projectId,
        lines: [{ description: "Termin 1", qty: "1", unitPrice: "5000000" }],
      },
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    expect(inv.body.projectId).toBe(s.projectId);

    const got = await s.api(`/sales-invoices/${inv.body.id}`);
    expect(got.body.project_id).toBe(s.projectId);

    const j = await journalRows(inv.body.journalId);
    expect(j.length).toBeGreaterThan(0);
    expect(j.every((r) => r.project_id === s.projectId)).toBe(true);

    const bad = await s.api("/sales-invoices", {
      body: {
        date: "2026-02-12",
        customerName: "PT Klien",
        projectId: randomUUID(),
        lines: [{ description: "x", qty: "1", unitPrice: "1" }],
      },
    });
    expect(bad.status).toBe(404);

    const report = await s.api("/contractor/reports/project-summary");
    expect(report.status).toBe(200);
    const row = report.body.rows.find((x: any) => x.id === s.projectId);
    expect(row).toMatchObject({ billed: "5000000.0000", invoiceCount: 1 });
    expect(report.body.totals.projectCount).toBeGreaterThanOrEqual(1);
  });
});
