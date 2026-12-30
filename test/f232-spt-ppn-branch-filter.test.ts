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
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body };
}

interface Ctx {
  token: string;
  companyId: string;
  api: (path: string, body?: unknown, method?: string) => Promise<{ status: number; body: any }>;
  csv: (path: string) => Promise<{ status: number; text: string }>;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f232${randomUUID()}@example.com`, password: "secret123", companyName: "F232 Filter Cabang PPN 1111" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, { token, companyId, body, method: method ?? (body !== undefined ? "POST" : "GET") });
  const csv = async (path: string) => {
    const res = await fetch(base + `/api/v1${path}`, {
      headers: { Authorization: `Bearer ${token}`, "X-Company-Id": companyId },
    });
    return { status: res.status, text: await res.text() };
  };
  return { token, companyId, api, csv };
}

beforeAll(async () => {
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0, "127.0.0.1");
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  if (app) await app.close();
});

describe("F232: filter cabang pada SPT Masa PPN 1111", () => {
  it("memfilter induk, lampiran A1, CSV induk/lampiran/coretax per cabang + branchId invalid 400", async () => {
    const s = await setup();
    const brA = await s.api("/branches", { name: "Cabang A" });
    expect(brA.status, JSON.stringify(brA.body)).toBe(201);
    const brB = await s.api("/branches", { name: "Cabang B" });
    expect(brB.status, JSON.stringify(brB.body)).toBe(201);
    const A = brA.body.id as string;
    const B = brB.body.id as string;

    // Keluaran: A (1.000.000 / 110.000), B (2.000.000 / 220.000), tanpa cabang (500.000 / 55.000)
    const f1 = await s.api("/tax-invoices", {
      date: "2026-04-10", direction: "OUT", partnerName: "PT Alpha", taxInvoiceNo: "010.000-26.20000001",
      dpp: "1000000", ppn: "110000", branchId: A,
    });
    expect(f1.status, JSON.stringify(f1.body)).toBe(201);
    const f2 = await s.api("/tax-invoices", {
      date: "2026-04-11", direction: "OUT", partnerName: "PT Beta", taxInvoiceNo: "010.000-26.20000002",
      dpp: "2000000", ppn: "220000", branchId: B,
    });
    expect(f2.status).toBe(201);
    const f3 = await s.api("/tax-invoices", {
      date: "2026-04-12", direction: "OUT", partnerName: "PT Tanpa Cabang", taxInvoiceNo: "010.000-26.20000003",
      dpp: "500000", ppn: "55000",
    });
    expect(f3.status).toBe(201);

    // Tanpa filter: ketiganya masuk
    const all = await s.api("/reports/spt-ppn-1111?month=2026-04");
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(all.body.branchId).toBeNull();
    expect(all.body.lampiran.a1.length).toBe(3);
    expect(Number(all.body.induk.totalDppKeluaran)).toBe(3500000);

    // Cabang A
    const a = await s.api(`/reports/spt-ppn-1111?month=2026-04&branchId=${A}`);
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(a.body.branchId).toBe(A);
    expect(a.body.lampiran.a1.length).toBe(1);
    expect(a.body.lampiran.a1[0].partner_name).toBe("PT Alpha");
    expect(Number(a.body.induk.totalDppKeluaran)).toBe(1000000);
    expect(Number(a.body.induk.totalPpnKeluaran)).toBe(110000);

    // Cabang B
    const b = await s.api(`/reports/spt-ppn-1111?month=2026-04&branchId=${B}`);
    expect(b.status).toBe(200);
    expect(b.body.lampiran.a1.length).toBe(1);
    expect(Number(b.body.induk.totalDppKeluaran)).toBe(2000000);

    // CSV induk
    const indukCsv = await s.csv(`/reports/spt-ppn-1111/induk.csv?month=2026-04&branchId=${B}`);
    expect(indukCsv.status).toBe(200);
    expect(indukCsv.text).toContain("2000000");

    // CSV lampiran A1
    const a1Csv = await s.csv(`/reports/spt-ppn-1111/a1.csv?month=2026-04&branchId=${A}`);
    expect(a1Csv.status).toBe(200);
    expect(a1Csv.text).toContain("PT Alpha");
    expect(a1Csv.text).not.toContain("PT Beta");
    expect(a1Csv.text).not.toContain("PT Tanpa Cabang");

    // CSV coretax
    const coreCsv = await s.csv(`/reports/spt-ppn-1111/a1/coretax.csv?month=2026-04&branchId=${A}`);
    expect(coreCsv.status).toBe(200);
    expect(coreCsv.text).toContain("PT Alpha");
    expect(coreCsv.text).not.toContain("PT Beta");

    // branchId invalid → 400 di semua endpoint
    for (const path of [
      "/reports/spt-ppn-1111?month=2026-04&branchId=zzz",
      "/reports/spt-ppn-1111/induk.csv?month=2026-04&branchId=zzz",
      "/reports/spt-ppn-1111/a1.csv?month=2026-04&branchId=zzz",
      "/reports/spt-ppn-1111/a1/coretax.csv?month=2026-04&branchId=zzz",
    ]) {
      const r = await s.api(path);
      expect(r.status, `${path} -> ${JSON.stringify(r.body)}`).toBe(400);
    }
  });
});
