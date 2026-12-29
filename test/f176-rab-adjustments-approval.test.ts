import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";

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

async function setupProject() {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `r${randomUUID()}@example.com`, password: "secret123", companyName: "RAB Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (path: string, opts: { body?: unknown; method?: string } = {}) =>
    call(`/api/v1${path}`, { token, companyId, body: opts.body, method: opts.method ?? (opts.body !== undefined ? "POST" : "GET") });
  const proj = await api("/contractor/projects", { body: { name: "Proyek RAB" } });
  expect(proj.status, JSON.stringify(proj.body)).toBe(201);
  const projectId = proj.body.id as string;
  const item = await api(`/contractor/projects/${projectId}/rab-items`, {
    body: { name: "Pekerjaan Tanah", unit: "m3", volume: "10", unitCost: "60000", unitPrice: "100000" },
  });
  expect(item.status, JSON.stringify(item.body)).toBe(201);
  return { projectId, api, itemId: item.body.id as string };
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0, "127.0.0.1");
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
}, 60000);

afterAll(async () => {
  if (app) await app.close();
});

describe("F176 RAB diskon, PPN, fee kontraktor, status persetujuan", () => {
  it("menghitung diskon, fee kontraktor, DPP, PPN, grand total", async () => {
    const s = await setupProject();
    const def = await s.api(`/contractor/projects/${s.projectId}/rab`);
    expect(def.status).toBe(200);
    expect(def.body.status).toBe("DRAFT");
    expect(def.body.adjustments).toMatchObject({
      discountPct: "0.0000", taxPct: "0.0000", contractorFeePct: "0.0000",
      discountAmount: "0.0000", contractorFeeAmount: "0.0000", dpp: "1000000.0000",
      taxAmount: "0.0000", grandTotal: "1000000.0000",
    });

    const set = await s.api(`/contractor/projects/${s.projectId}/rab-settings`, {
      method: "PUT",
      body: { discountPct: "10", contractorFeePct: "5", taxPct: "11" },
    });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(set.body.adjustments).toEqual({
      discountPct: "10.0000",
      taxPct: "11.0000",
      contractorFeePct: "5.0000",
      discountAmount: "100000.0000",
      netSubtotal: "900000.0000",
      contractorFeeAmount: "45000.0000",
      dpp: "945000.0000",
      taxAmount: "103950.0000",
      grandTotal: "1048950.0000",
    });
  });

  it("memvalidasi persentase 0..100", async () => {
    const s = await setupProject();
    const bad1 = await s.api(`/contractor/projects/${s.projectId}/rab-settings`, { method: "PUT", body: { discountPct: "-1" } });
    expect(bad1.status).toBe(400);
    const bad2 = await s.api(`/contractor/projects/${s.projectId}/rab-settings`, { method: "PUT", body: { taxPct: "101" } });
    expect(bad2.status).toBe(400);
    const bad3 = await s.api(`/contractor/projects/${s.projectId}/rab-settings`, { method: "PUT", body: { contractorFeePct: "abc" } });
    expect(bad3.status).toBe(400);
  });

  it("mengatur transisi status RAB dan mengunci edit saat APPROVED", async () => {
    const s = await setupProject();
    const bad = await s.api(`/contractor/projects/${s.projectId}/rab-status`, { method: "PATCH", body: { status: "NOPE" } });
    expect(bad.status).toBe(400);
    const direct = await s.api(`/contractor/projects/${s.projectId}/rab-status`, { method: "PATCH", body: { status: "APPROVED" } });
    expect(direct.status).toBe(409);

    const sub = await s.api(`/contractor/projects/${s.projectId}/rab-status`, { method: "PATCH", body: { status: "SUBMITTED" } });
    expect(sub.status, JSON.stringify(sub.body)).toBe(200);
    expect(sub.body.status).toBe("SUBMITTED");

    const rej = await s.api(`/contractor/projects/${s.projectId}/rab-status`, { method: "PATCH", body: { status: "REJECTED" } });
    expect(rej.status).toBe(200);
    expect(rej.body.status).toBe("REJECTED");

    const again = await s.api(`/contractor/projects/${s.projectId}/rab-status`, { method: "PATCH", body: { status: "SUBMITTED" } });
    expect(again.status).toBe(200);

    const appr = await s.api(`/contractor/projects/${s.projectId}/rab-status`, { method: "PATCH", body: { status: "APPROVED" } });
    expect(appr.status, JSON.stringify(appr.body)).toBe(200);
    expect(appr.body.status).toBe("APPROVED");
    expect(appr.body.approvedAt).toBeTruthy();
    expect(appr.body.approvedBy).toBeTruthy();

    const lockItem = await s.api(`/contractor/rab-items/${s.itemId}`, { method: "PUT", body: { volume: "20" } });
    expect(lockItem.status).toBe(409);
    const lockSettings = await s.api(`/contractor/projects/${s.projectId}/rab-settings`, { method: "PUT", body: { taxPct: "11" } });
    expect(lockSettings.status).toBe(409);
    const lockGroup = await s.api(`/contractor/projects/${s.projectId}/rab-groups`, { body: { name: "Grup" } });
    expect(lockGroup.status).toBe(409);

    const reset = await s.api(`/contractor/projects/${s.projectId}/rab-status`, { method: "PATCH", body: { status: "DRAFT" } });
    expect(reset.status).toBe(200);
    expect(reset.body.status).toBe("DRAFT");
    expect(reset.body.approvedAt).toBeNull();
    expect(reset.body.approvedBy).toBeNull();
    const unlock = await s.api(`/contractor/rab-items/${s.itemId}`, { method: "PUT", body: { volume: "20" } });
    expect(unlock.status).toBe(200);
  });

  it("menampilkan ringkasan adjustmen di cetakan HTML dan ekspor CSV", async () => {
    const s = await setupProject();
    await s.api(`/contractor/projects/${s.projectId}/rab-settings`, {
      method: "PUT",
      body: { discountPct: "10", contractorFeePct: "5", taxPct: "11" },
    });
    await s.api(`/contractor/projects/${s.projectId}/rab-status`, { method: "PATCH", body: { status: "SUBMITTED" } });
    const print = await s.api(`/contractor/projects/${s.projectId}/rab/print`);
    expect(print.status).toBe(200);
    expect(print.text).toContain("Grand Total");
    expect(print.text).toContain("1.048.950");
    expect(print.text).toContain("Status RAB: <b>SUBMITTED</b>");
    const csv = await s.api(`/contractor/projects/${s.projectId}/rab/export`);
    expect(csv.status).toBe(200);
    expect(csv.text).toContain("Grand Total");
    expect(csv.text).toContain("1048950.0000");
    expect(csv.text).toContain("Status RAB,,,,,,,,,,,SUBMITTED");
  });
});
