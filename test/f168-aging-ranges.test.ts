// F168: rentang umur piutang/utang kustom (preferensi general.agingRanges)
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

async function setup() {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f168-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: "F168 Umur" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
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
  if (app) await app.close();
});

describe("F168 rentang umur piutang kustom", () => {
  it("bucket kustom dari preferensi dipakai laporan umur & grafik, validasi pola", async () => {
    const s = await setup();

    const bad = await call("/api/v1/module-preferences/general", {
      token: s.token, companyId: s.companyId, method: "PUT", body: { agingRanges: "14,abc" },
    });
    expect(bad.status).toBe(400);

    const put = await call("/api/v1/module-preferences/general", {
      token: s.token, companyId: s.companyId, method: "PUT", body: { agingRanges: "14,30,60" },
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.values.agingRanges).toBe("14,30,60");

    const mkInv = async (customerName: string, date: string, dueDate: string, unitPrice: string) => {
      const r = await call("/api/v1/sales-invoices", {
        token: s.token, companyId: s.companyId,
        body: { date, dueDate, customerName, lines: [{ description: "Pump", qty: "1", unitPrice }] },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
    };
    await mkInv("PT A", "2026-06-10", "2026-06-20", "100000"); // 10 hari → 1_14
    await mkInv("PT B", "2026-05-01", "2026-06-01", "200000"); // 29 hari → 15_30
    await mkInv("PT C", "2026-04-01", "2026-05-01", "300000"); // 60 hari → 31_60
    await mkInv("PT D", "2026-01-01", "2026-03-01", "400000"); // 121 hari → OVER_60
    await mkInv("PT E", "2026-06-25", "2026-07-15", "50000"); // belum jatuh tempo → CURRENT

    const ag = await call("/api/v1/reports/aging-receivable?asOf=2026-06-30", { token: s.token, companyId: s.companyId });
    expect(ag.status, JSON.stringify(ag.body)).toBe(200);
    expect(ag.body.totals.current).toBe("50000.0000");
    expect(ag.body.totals.d1_14).toBe("100000.0000");
    expect(ag.body.totals.d15_30).toBe("200000.0000");
    expect(ag.body.totals.d31_60).toBe("300000.0000");
    expect(ag.body.totals.over_60).toBe("400000.0000");
    expect(ag.body.totals.total).toBe("1050000.0000");
    const rowD = (ag.body.rows as any[]).find((r) => r.customer_name === "PT D");
    expect(rowD.bucket).toBe("OVER_60");

    const chart = await call("/api/v1/reports/aging-receivable-chart?asOf=2026-06-30", { token: s.token, companyId: s.companyId });
    expect(chart.status, JSON.stringify(chart.body)).toBe(200);
    expect(chart.body.buckets.map((b: any) => b.label)).toEqual(["Belum Jatuh Tempo", "1-14", "15-30", "31-60", ">60"]);
    expect(chart.body.buckets.map((b: any) => b.key)).toEqual(["current", "d1_14", "d15_30", "d31_60", "over_60"]);
    const byKey = Object.fromEntries(chart.body.buckets.map((b: any) => [b.key, b.amount]));
    expect(byKey.d1_14).toBe("100000.0000");
    expect(byKey.over_60).toBe("400000.0000");

    const csv = await call("/api/v1/reports/export?report=aging-receivable-chart&asOf=2026-06-30", { token: s.token, companyId: s.companyId });
    expect(csv.status, csv.text).toBe(200);
    expect(csv.text).toContain(">60");

    // Nilai tidak menaik diabaikan → kembali ke bucket default 30/60/90
    const put2 = await call("/api/v1/module-preferences/general", {
      token: s.token, companyId: s.companyId, method: "PUT", body: { agingRanges: "60,30" },
    });
    expect(put2.status, JSON.stringify(put2.body)).toBe(200);
    const def = await call("/api/v1/reports/aging-receivable?asOf=2026-06-30", { token: s.token, companyId: s.companyId });
    expect(def.status, JSON.stringify(def.body)).toBe(200);
    expect(def.body.totals.d1_30).toBe("300000.0000");
    expect(def.body.totals.d31_60).toBe("300000.0000");
    expect(def.body.totals.over_90).toBe("400000.0000");
  });
});
