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

async function call(path: string, opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.companyId) headers["X-Company-Id"] = opts.companyId;
  const method = opts.method ?? (opts.body ? "POST" : "GET");
  const res = await fetch(base + path, {
    method,
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* csv or empty */ }
  return { status: res.status, body, headers: res.headers, text };
}

async function setup() {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f145-${randomUUID()}@example.com`, password: "secret123", companyName: "F145 Co" },
  });
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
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

describe("F145 grafik umur piutang & utang", () => {
  it("bucket berlabel + persentase, per pelanggan/pemasok, CSV, validasi", async () => {
    const s = await setup();
    const mkInv = async (customerName: string, date: string, dueDate: string, unitPrice: string) => {
      const r = await call("/api/v1/sales-invoices", {
        token: s.token, companyId: s.companyId,
        body: { date, dueDate, customerName, lines: [{ description: "Pump", qty: "1", unitPrice }] },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
    };
    await mkInv("PT Maju", "2026-01-05", "2026-01-10", "1000000");
    await mkInv("PT Maju", "2026-03-01", "2026-03-20", "500000");
    await mkInv("PT Mundur", "2026-02-20", "2026-02-25", "2000000");

    const r = await call("/api/v1/reports/aging-receivable-chart?asOf=2026-03-10", { token: s.token, companyId: s.companyId });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.kind).toBe("RECEIVABLE");
    expect(r.body.as_of).toBe("2026-03-10");
    expect(r.body.buckets.length).toBe(5);
    const labels = r.body.buckets.map((b: any) => b.label);
    expect(labels).toEqual(["Belum Jatuh Tempo", "1-30", "31-60", "61-90", ">90"]);
    expect(r.body.totals.total).toBe("3500000.0000");

    // PT Maju: 2026-03-01 due 03-20 -> belum jatuh tempo 500000; 2026-01-05 due 01-10 -> 59 hari (31-60) 1000000
    // PT Mundur: 2026-02-20 due 02-25 -> 13 hari (1-30) 2000000
    const byKey = Object.fromEntries(r.body.buckets.map((b: any) => [b.key, b]));
    expect(byKey.current.amount).toBe("500000.0000");
    expect(byKey.d1_30.amount).toBe("2000000.0000");
    expect(byKey.d31_60.amount).toBe("1000000.0000");
    expect(byKey.current.invoices).toBe(1);
    expect(byKey.d1_30.percent).toBe("57.1428");

    expect(r.body.parties.length).toBe(2);
    expect(r.body.parties[0].name).toBe("PT Mundur");
    expect(r.body.parties[0].total).toBe("2000000.0000");
    expect(r.body.parties[1].name).toBe("PT Maju");
    expect(r.body.parties[1].total).toBe("1500000.0000");
    expect(r.body.parties[1].buckets.d31_60).toBe("1000000.0000");
    expect(r.body.parties[1].buckets.current).toBe("500000.0000");

    const noAsOf = await call("/api/v1/reports/aging-receivable-chart", { token: s.token, companyId: s.companyId });
    expect(noAsOf.status).toBe(400);

    // sisi utang: kosong tapi struktur sama
    const p = await call("/api/v1/reports/aging-payable-chart?asOf=2026-03-10", { token: s.token, companyId: s.companyId });
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.kind).toBe("PAYABLE");
    expect(p.body.totals.total).toBe("0.0000");
    expect(p.body.parties.length).toBe(0);

    const csv = await call("/api/v1/reports/export?report=aging-receivable-chart&asOf=2026-03-10", { token: s.token, companyId: s.companyId });
    expect(csv.status, csv.text).toBe(200);
    expect(csv.text).toContain("BUCKET");
    expect(csv.text).toContain("PARTY");
    expect(csv.text).toContain("PT Maju");
    expect(csv.text).toContain("31-60");

    const csvBad = await call("/api/v1/reports/export?report=aging-receivable-chart", { token: s.token, companyId: s.companyId });
    expect(csvBad.status).toBe(400);
  });
});
