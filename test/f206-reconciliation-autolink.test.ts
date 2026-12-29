// F206: tautan otomatis sumber dokumen & kandidat rekonsiliasi manual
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
    body: { email: `f206-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: "F206 Recon" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

async function makeSo(s: { token: string; companyId: string }, date: string, unitPrice: string) {
  const r = await call("/api/v1/sales-orders", {
    token: s.token,
    companyId: s.companyId,
    body: {
      date,
      customerName: "Pelanggan F206",
      memo: "SO F206",
      lines: [{ description: "Barang F206", qty: "1", unitPrice }],
    },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as Record<string, any>;
}

async function makeSi(s: { token: string; companyId: string }, date: string, unitPrice: string) {
  const r = await call("/api/v1/sales-invoices", {
    token: s.token,
    companyId: s.companyId,
    body: {
      date,
      customerName: "Pelanggan F206",
      taxAmount: "0",
      memo: "SI F206",
      lines: [{ description: "Barang F206", qty: "1", unitPrice }],
    },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as Record<string, any>;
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

describe("F206 automatic source linking & reconciliation candidates", () => {
  it("auto-fills amounts/dates from source docs, lists candidates, auto-matches, validates", async () => {
    const s = await setup();

    // Dokumen sumber: SO/SI pasangan persis (1 hari beda)
    const so1 = await makeSo(s, "2026-12-10", "1000000");
    const si1 = await makeSi(s, "2026-12-11", "1000000");
    expect(Number(so1.total)).toBe(1000000);
    expect(Number(si1.total)).toBe(1000000);

    // 1) amount kosong -> otomatis dari dokumen sumber, tanggal dari sumber A
    const auto = await call("/api/v1/manual-reconciliations", {
      token: s.token,
      companyId: s.companyId,
      body: { moduleA: "sales_order", refA: so1.number, moduleB: "sales_invoice", refB: si1.number },
    });
    expect(auto.status, JSON.stringify(auto.body)).toBe(201);
    expect(Number(auto.body.amountA)).toBe(1000000);
    expect(Number(auto.body.amountB)).toBe(1000000);
    expect(auto.body.status).toBe("MATCHED");
    expect(auto.body.date).toBe("2026-12-10");
    expect(auto.body.linked).toEqual({ a: true, b: true });

    // duplikat tetap ditolak
    const dup = await call("/api/v1/manual-reconciliations", {
      token: s.token,
      companyId: s.companyId,
      body: { moduleA: "sales_order", refA: so1.number, moduleB: "sales_invoice", refB: si1.number },
    });
    expect(dup.status).toBe(409);

    // ref tidak ada di sumber tanpa amount -> 400
    const missing = await call("/api/v1/manual-reconciliations", {
      token: s.token,
      companyId: s.companyId,
      body: { moduleA: "sales_order", refA: "SO-TIDAK-ADA", moduleB: "sales_invoice", refB: si1.number },
    });
    expect(missing.status).toBe(400);

    // Hal ini tidak relevan untuk kandidat berikut karena pasangan sudah terhubung.

    // 2) Dokumen pasangan selisih kecil (500) beda 1 hari
    const so2 = await makeSo(s, "2026-12-15", "500000");
    const si2 = await makeSi(s, "2026-12-16", "499500");
    // SO3 tanpa pasangan
    await makeSo(s, "2026-12-17", "300000");

    const q = `/api/v1/manual-reconciliations/candidates?moduleA=SALES_ORDER&moduleB=SALES_INVOICE&from=2026-12-01&to=2026-12-31`;
    // toleransi 0 -> tidak ada kandidat
    const zero = await call(`${q}&tolerance=0`, { token: s.token, companyId: s.companyId });
    expect(zero.status, JSON.stringify(zero.body)).toBe(200);
    expect(zero.body.data).toEqual([]);

    // toleransi 1000 -> hanya SO2/SI2 (SO1/SI1 sudah terekon)
    const cand = await call(`${q}&tolerance=1000`, { token: s.token, companyId: s.companyId });
    expect(cand.status, JSON.stringify(cand.body)).toBe(200);
    expect(cand.body.data).toHaveLength(1);
    expect(cand.body.data[0].refA).toBe(so2.number);
    expect(cand.body.data[0].refB).toBe(si2.number);
    expect(Number(cand.body.data[0].difference)).toBe(500);
    expect(cand.body.data[0].exact).toBe(false);
    expect(cand.body.data[0].daysApart).toBe(1);
    expect(cand.body.totals).toEqual({ candidates: 1, exact: 0, near: 1 });

    // 3) auto-match membuat rekonsiliasi dari kandidat
    const matched = await call("/api/v1/manual-reconciliations/auto-match", {
      token: s.token,
      companyId: s.companyId,
      body: { moduleA: "SALES_ORDER", moduleB: "SALES_INVOICE", from: "2026-12-01", to: "2026-12-31", tolerance: 1000 },
    });
    expect(matched.status, JSON.stringify(matched.body)).toBe(201);
    expect(matched.body.created).toBe(1);
    expect(matched.body.data[0].status).toBe("DIFFERENCE");
    expect(matched.body.data[0].note).toBe("Auto-match F206");

    // kandidat kini kosong
    const after = await call(`${q}&tolerance=1000`, { token: s.token, companyId: s.companyId });
    expect(after.body.data).toEqual([]);

    // 4) validasi parameter
    const sameMod = await call(`${q.replace(/SALES_INVOICE/, "SALES_ORDER")}`, { token: s.token, companyId: s.companyId });
    expect(sameMod.status).toBe(400);
    const badDays = await call(`${q}&days=-1`, { token: s.token, companyId: s.companyId });
    expect(badDays.status).toBe(400);
    const badMod = await call(`/api/v1/manual-reconciliations/candidates?moduleA=NOPE&moduleB=SALES_INVOICE`, {
      token: s.token,
      companyId: s.companyId,
    });
    expect(badMod.status).toBe(400);
  });
});
