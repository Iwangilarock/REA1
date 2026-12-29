// F170: Laporan Bahan Baku Terpakai per Proyek (Daftar & Rincian) + CSV
import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";

let app: INestApplication;
let base = "";

async function call(path: string, opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.companyId) headers["X-Company-Id"] = opts.companyId;
  const res = await fetch(base + path, {
    method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* csv */ }
  return { status: res.status, body, text };
}

let seq = 0;
async function setup() {
  seq += 1;
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f170-${seq}-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: `F170 ${seq}` },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, { token, companyId, body, method: method ?? (body !== undefined ? "POST" : "GET") });

  const wh = await api("/warehouses", { name: "Gudang Proyek F170" });
  expect(wh.status, JSON.stringify(wh.body)).toBe(201);
  const item1 = await api("/items", {
    code: `I170A-${seq}`, name: "Semen F170", type: "INVENTORY", unitPrice: "100000", purchasePrice: "60000", isActive: true,
  });
  expect(item1.status, JSON.stringify(item1.body)).toBe(201);
  const item2 = await api("/items", {
    code: `I170B-${seq}`, name: "Pasir F170", type: "INVENTORY", unitPrice: "60000", purchasePrice: "40000", isActive: true,
  });
  expect(item2.status, JSON.stringify(item2.body)).toBe(201);
  const adj = await api("/item-adjustments", {
    itemId: item1.body.id, warehouseId: wh.body.id, date: "2026-03-01", qty: "50", unitCost: "60000",
  });
  expect(adj.status, JSON.stringify(adj.body)).toBe(201);
  const adj2 = await api("/item-adjustments", {
    itemId: item2.body.id, warehouseId: wh.body.id, date: "2026-03-01", qty: "20", unitCost: "40000",
  });
  expect(adj2.status, JSON.stringify(adj2.body)).toBe(201);

  const proj = await api("/contractor/projects", {
    name: "Proyek F170", customerName: "PT Klien F170", contractNo: "K-170",
    startDate: "2026-01-01", endDate: "2026-12-31", warehouseId: wh.body.id,
  });
  expect(proj.status, JSON.stringify(proj.body)).toBe(201);
  const projectId = proj.body.id as string;
  const proj2 = await api("/contractor/projects", {
    name: "Proyek Lain F170", customerName: "PT Klien Lain", contractNo: "K-171",
    startDate: "2026-01-01", endDate: "2026-12-31", warehouseId: wh.body.id,
  });
  expect(proj2.status, JSON.stringify(proj2.body)).toBe(201);

  const post = (pid: string, body: unknown) => api(`/contractor/projects/${pid}/materials`, body);
  const m1 = await post(projectId, {
    date: "2026-03-10", type: "USAGE", warehouseId: wh.body.id, memo: "Pakai Maret",
    lines: [
      { itemId: item1.body.id, qty: "10", unitCost: "60000" },
      { itemId: item2.body.id, qty: "5", unitCost: "40000" },
    ],
  });
  expect(m1.status, JSON.stringify(m1.body)).toBe(201);
  const m2 = await post(projectId, {
    date: "2026-04-05", type: "USAGE", warehouseId: wh.body.id, memo: "Pakai April",
    lines: [{ itemId: item1.body.id, qty: "4", unitCost: "60000" }],
  });
  expect(m2.status, JSON.stringify(m2.body)).toBe(201);
  const m3 = await post(projectId, {
    date: "2026-04-10", type: "RETURN", warehouseId: wh.body.id, memo: "Sisa kembali",
    lines: [{ itemId: item1.body.id, qty: "2", unitCost: "60000" }],
  });
  expect(m3.status, JSON.stringify(m3.body)).toBe(201);
  return {
    api, companyId, projectId, project2Id: proj2.body.id as string,
    item1: item1.body.id as string, item1Code: item1.body.code as string, item2: item2.body.id as string,
  };
}

beforeAll(async () => {
  const { getDb } = await import("../src/db.js");
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});

afterAll(async () => {
  await app?.close();
});

describe("F170 laporan bahan baku terpakai per proyek", () => {
  it("daftar & rincian pemakaian bahan + filter + CSV", async () => {
    const s = await setup();

    const list = await s.api("/reports/project-materials");
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.rows.length).toBe(3);
    const first = list.body.rows[0];
    expect(first.projectName).toBe("Proyek F170");
    expect(first.date).toBe("2026-03-10");
    expect(first.type).toBe("USAGE");
    expect(first.warehouse).toBe("Gudang Proyek F170");
    expect(first.lineCount).toBe(2);
    expect(first.qty).toBe("15.0000");
    expect(first.amount).toBe("800000.0000");
    expect(list.body.totals.documentCount).toBe(3);
    expect(list.body.totals.lineCount).toBe(4);
    expect(list.body.totals.qty).toBe("21.0000");
    expect(list.body.totals.amount).toBe("1160000.0000");

    const range = await s.api("/reports/project-materials?from=2026-04-01&to=2026-04-30");
    expect(range.body.rows.length).toBe(2);
    expect(range.body.totals.qty).toBe("6.0000");
    expect(range.body.totals.amount).toBe("360000.0000");

    const byProject = await s.api(`/reports/project-materials?projectId=${s.project2Id}`);
    expect(byProject.body.rows.length).toBe(0);
    const byItem = await s.api(`/reports/project-materials?item=${encodeURIComponent(s.item1Code)}`);
    expect(byItem.body.rows.length).toBe(3);
    expect(byItem.body.totals.lineCount).toBe(3);

    const detail = await s.api("/reports/project-materials-detail");
    expect(detail.status, JSON.stringify(detail.body)).toBe(200);
    expect(detail.body.rows.length).toBe(2);
    const semen = detail.body.rows.find((x: any) => x.itemId === s.item1)!;
    expect(semen.projectName).toBe("Proyek F170");
    expect(semen.usageQty).toBe("14.0000");
    expect(semen.returnQty).toBe("2.0000");
    expect(semen.usedQty).toBe("12.0000");
    expect(semen.usageCost).toBe("840000.0000");
    expect(semen.returnCost).toBe("120000.0000");
    expect(semen.usedCost).toBe("720000.0000");
    const pasir = detail.body.rows.find((x: any) => x.itemId === s.item2)!;
    expect(pasir.usedQty).toBe("5.0000");
    expect(pasir.usedCost).toBe("200000.0000");
    expect(detail.body.totals.usedQty).toBe("17.0000");
    expect(detail.body.totals.usedCost).toBe("920000.0000");

    const detailFiltered = await s.api(`/reports/project-materials-detail?projectId=${s.projectId}&item=${encodeURIComponent(s.item1Code)}`);
    expect(detailFiltered.body.rows.length).toBe(1);
    expect(detailFiltered.body.rows[0].usedQty).toBe("12.0000");

    const badDate = await s.api("/reports/project-materials?from=2026-13-99");
    expect(badDate.status).toBe(400);
    const badProject = await s.api("/reports/project-materials?projectId=not-a-uuid");
    expect(badProject.status).toBe(404);

    const csvList = await s.api("/reports/export?report=project-materials&from=2026-03-01&to=2026-04-30");
    expect(csvList.status, csvList.text).toBe(200);
    expect(csvList.text).toContain("Proyek,Nomor,Tanggal,Jenis,Gudang");
    expect(csvList.text).toContain("Pakai Maret");

    const csvDetail = await s.api("/reports/export?report=project-materials-detail");
    expect(csvDetail.status, csvDetail.text).toBe(200);
    expect(csvDetail.text).toContain("Qty Terpakai");
    expect(csvDetail.text).toContain("12.0000");
  }, 120000);
});
