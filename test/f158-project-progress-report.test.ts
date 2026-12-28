// F158: laporan progres proyek, daftar survei proyek, rincian survei proyek (+ CSV)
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
  try {
    body = JSON.parse(text);
  } catch {
    /* csv */
  }
  return { status: res.status, body, text };
}

let seq = 0;
async function setup() {
  seq += 1;
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f158-${seq}-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: `F158 ${seq}` },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, { token, companyId, body, method: method ?? (body !== undefined ? "POST" : "GET") });
  const wh = await api("/warehouses", { name: "Gudang Proyek" });
  expect(wh.status, JSON.stringify(wh.body)).toBe(201);
  const proj = await api("/contractor/projects", {
    name: "Proyek Gedung B",
    customerName: "PT Klien B",
    contractNo: "K-009",
    startDate: "2026-01-01",
    endDate: "2026-06-30",
    warehouseId: wh.body.id,
  });
  expect(proj.status, JSON.stringify(proj.body)).toBe(201);
  const projectId = proj.body.id as string;
  const group = await api(`/contractor/projects/${projectId}/rab-groups`, { code: "G1", name: "Struktur", sortOrder: 1 });
  expect(group.status, JSON.stringify(group.body)).toBe(201);
  const item1 = await api(`/contractor/projects/${projectId}/rab-items`, {
    groupId: group.body.id,
    name: "Bekisting",
    unit: "m2",
    volume: "20",
    unitCost: "100000",
    unitPrice: "200000",
  });
  expect(item1.status, JSON.stringify(item1.body)).toBe(201);
  const item2 = await api(`/contractor/projects/${projectId}/rab-items`, {
    groupId: group.body.id,
    name: "Pengecoran",
    unit: "m3",
    volume: "5",
    unitCost: "200000",
    unitPrice: "300000",
  });
  expect(item2.status, JSON.stringify(item2.body)).toBe(201);
  const survey = await api(`/contractor/projects/${projectId}/surveys`, {
    date: "2026-02-20",
    surveyor: "Budi",
    memo: "Survei 1",
    lines: [
      { rabItemId: item1.body.id, progressPct: "50" },
      { rabItemId: item2.body.id, progressPct: "100" },
    ],
  });
  expect(survey.status, JSON.stringify(survey.body)).toBe(201);
  return { api, projectId, surveyId: survey.body.id as string, item1Id: item1.body.id as string };
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});

afterAll(async () => {
  await app.close();
});

describe("F158 laporan progres & survei proyek", () => {
  it("progres proyek menghitung nilai RAB, bobot progres, dan sisa", async () => {
    const s = await setup();
    const r = await s.api("/reports/project-progress");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.rows.length).toBe(1);
    const row = r.body.rows[0];
    expect(row.name).toBe("Proyek Gedung B");
    expect(row.rabItems).toBe(2);
    expect(row.rabPrice).toBe("5500000.0000");
    expect(row.progressPct).toBe("63.6363");
    expect(row.surveyCount).toBe(1);
    expect(row.lastSurveyDate).toBe("2026-02-20");
    expect(Number(row.remainingValue)).toBeCloseTo(5500000 - Number(row.progressValue), 2);
    expect(r.body.totals.rabPrice).toBe("5500000.0000");
    expect(r.body.totals.projectCount).toBe(1);

    const filtered = await s.api(`/reports/project-progress?projectId=${s.projectId}`);
    expect(filtered.body.rows.length).toBe(1);
    const empty = await s.api(`/reports/project-progress?projectId=${randomUUID()}`);
    expect(empty.body.rows.length).toBe(0);
  });

  it("daftar survei proyek memfilter tanggal dan proyek", async () => {
    const s = await setup();
    const r = await s.api("/reports/project-surveys?from=2026-02-01&to=2026-02-28");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.rows.length).toBe(1);
    expect(r.body.rows[0]).toMatchObject({
      projectName: "Proyek Gedung B",
      number: "CSV-000001",
      date: "2026-02-20",
      surveyor: "Budi",
      lineCount: 2,
      progressPct: "63.6363",
    });
    const out = await s.api("/reports/project-surveys?from=2026-03-01");
    expect(out.body.rows.length).toBe(0);
    const bad = await s.api("/reports/project-surveys?from=2026-13-40");
    expect(bad.status).toBe(400);
    const badRange = await s.api("/reports/project-surveys?from=2026-03-01&to=2026-02-01");
    expect(badRange.status).toBe(400);
  });

  it("rincian survei proyek memuat baris RAB dan nilai progres", async () => {
    const s = await setup();
    const r = await s.api(`/reports/project-survey-detail?surveyId=${s.surveyId}`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.number).toBe("CSV-000001");
    expect(r.body.rows.length).toBe(2);
    const bekisting = r.body.rows.find((x: any) => x.itemName === "Bekisting");
    expect(bekisting).toMatchObject({
      unit: "m2",
      rabVolume: "20.0000",
      rabPrice: "4000000.0000",
      progressPct: "50.0000",
      progressValue: "2000000.0000",
    });
    expect(r.body.totals.rabPrice).toBe("5500000.0000");

    const missing = await s.api(`/reports/project-survey-detail?surveyId=${randomUUID()}`);
    expect(missing.status).toBe(404);
    const invalid = await s.api("/reports/project-survey-detail?surveyId=abc");
    expect(invalid.status).toBe(404);
  });

  it("ekspor CSV ketiga laporan memuat header yang benar", async () => {
    const s = await setup();
    const a = await s.api("/reports/export?report=project-progress");
    expect(a.status).toBe(200);
    expect(a.text.split("\n")[0]).toContain("Nilai RAB");
    expect(a.text.split("\n")[1]).toContain("Proyek Gedung B");
    const b = await s.api("/reports/export?report=project-surveys");
    expect(b.status).toBe(200);
    expect(b.text.split("\n")[0]).toContain("Petugas");
    expect(b.text.split("\n")[1]).toContain("CSV-000001");
    const c = await s.api(`/reports/export?report=project-survey-detail&surveyId=${s.surveyId}`);
    expect(c.status).toBe(200);
    expect(c.text.split("\n")[0]).toContain("Volume Progres");
    expect(c.text).toContain("Bekisting");
  });
});
