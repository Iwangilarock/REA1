// F180: laporan PPh Final UMKM 0,5% (PP 55/2022) — omzet bulanan, bebas pajak s.d. Rp500 juta/tahun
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
    body: { email: `f180-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: "F180 UMKM" },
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

describe("F180 laporan PPh Final UMKM 0,5%", () => {
  it("menghitung omzet bulanan, bebas pajak Rp500 juta, PPh final 0,5%, retur mengurangi omzet, dan CSV", async () => {
    const s = await setup();

    const mkInv = async (date: string, unitPrice: string) => {
      const r = await call("/api/v1/sales-invoices", {
        token: s.token, companyId: s.companyId,
        body: { date, customerName: "PT UMKM", lines: [{ description: "Barang", qty: "1", unitPrice }] },
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return r.body;
    };
    const jan = await mkInv("2026-01-15", "300000000");
    await mkInv("2026-02-10", "250000000");

    const ret = await call("/api/v1/sales-returns", {
      token: s.token, companyId: s.companyId,
      body: { invoiceId: jan.id, date: "2026-03-05", lines: [{ description: "Retur", qty: "1", unitPrice: "20000000" }] },
    });
    expect(ret.status, JSON.stringify(ret.body)).toBe(201);

    const bad = await call("/api/v1/reports/umkm-final-tax?year=abc", { token: s.token, companyId: s.companyId });
    expect(bad.status).toBe(400);

    const rep = await call("/api/v1/reports/umkm-final-tax?year=2026", { token: s.token, companyId: s.companyId });
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    const months = rep.body.months as any[];
    expect(months).toHaveLength(12);
    const m = Object.fromEntries(months.map((x) => [x.month, x]));
    expect(m["2026-01"].omzet).toBe("300000000.0000");
    expect(m["2026-01"].taxableBase).toBe("0.0000");
    expect(m["2026-01"].pphFinal).toBe("0.0000");
    expect(m["2026-02"].omzet).toBe("250000000.0000");
    expect(m["2026-02"].cumulativeOmzet).toBe("550000000.0000");
    expect(m["2026-02"].taxableBase).toBe("50000000.0000");
    expect(m["2026-02"].pphFinal).toBe("250000.0000");
    expect(m["2026-03"].salesReturns).toBe("20000000.0000");
    expect(m["2026-03"].omzet).toBe("-20000000.0000");
    expect(m["2026-03"].cumulativeOmzet).toBe("530000000.0000");
    expect(m["2026-03"].taxableBase).toBe("30000000.0000");
    expect(m["2026-03"].cumulativeTax).toBe("150000.0000");
    expect(m["2026-03"].pphFinal).toBe("-100000.0000");
    expect(m["2026-04"].pphFinal).toBe("0.0000");
    expect(rep.body.rate).toBe("0.5");
    expect(rep.body.exemptionLimit).toBe("500000000.0000");
    expect(rep.body.totals.omzet).toBe("530000000.0000");
    expect(rep.body.totals.taxableBase).toBe("30000000.0000");
    expect(rep.body.totals.pphFinal).toBe("150000.0000");

    const csv = await call("/api/v1/reports/export?report=umkm-final-tax&year=2026", { token: s.token, companyId: s.companyId });
    expect(csv.status, csv.text).toBe(200);
    expect(csv.text).toContain("PPh Final 0,5%");
    expect(csv.text).toContain("250000.0000");
    expect(csv.text).toContain("TOTAL");
  });
});
