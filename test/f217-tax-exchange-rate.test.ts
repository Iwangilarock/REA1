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
  const res = await fetch(base + path, { method, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* CSV */ }
  return { status: res.status, body, text, headers: res.headers };
}

interface Ctx { token: string; companyId: string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f217${randomUUID()}@example.com`, password: "secret123", companyName: "F217 Kurs Pajak" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

async function makeInvoice(s: Ctx): Promise<Record<string, any>> {
  const r = await api(s, "/purchase-invoices", {
    date: "2026-05-01",
    supplierName: "PT Impor F217",
    lines: [{ description: "Mesin impor", qty: 1, unitPrice: 1000 }],
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}

async function balanceOf(s: Ctx, code: string): Promise<number> {
  const tb = await api(s, "/reports/trial-balance");
  const rows = (tb.body.lines ?? []) as any[];
  const row = rows.find((r) => r.code === code);
  return row ? Number(row.balance) : 0;
}

beforeAll(async () => {
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  const a = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${a.port}`;
});

afterAll(async () => {
  await app?.close();
});

describe("F217 Kurs Pajak (KMK) Terpisah pada PPN Impor Valas", () => {
  it("DPP, PPN, PPh 22 dihitung dari taxExchangeRate; tanpa taxExchangeRate default sama kurs transaksi", async () => {
    const s = await setup();
    const inv = await makeInvoice(s);

    // Tanpa kurs pajak: taxExchangeRate = exchangeRate (perilaku lama tetap)
    const def = await api(s, "/purchase-import-vats", {
      date: "2026-05-08", purchaseInvoiceId: inv.id, currencyCode: "USD",
      foreignAmount: 100, exchangeRate: 16000, vatRate: 11, pph22: true, hasApi: false,
    });
    expect(def.status, JSON.stringify(def.body)).toBe(201);
    expect(def.body.exchangeRate).toBe("16000.0000");
    expect(def.body.taxExchangeRate).toBe("16000.0000");
    expect(def.body.dpp).toBe("1600000.0000");
    expect(def.body.vatAmount).toBe("176000.0000"); // 1.600.000 x 11%
    expect(def.body.pph22Amount).toBe("56000.0000"); // 1.600.000 x 3,5%

    // Kurs pajak KMK 16500 terpisah dari kurs transaksi 16000
    const before1150 = await balanceOf(s, "1150");
    const before2100 = await balanceOf(s, "2100");
    const before1300 = await balanceOf(s, "1300");
    const before2200 = await balanceOf(s, "2200");
    const kmk = await api(s, "/purchase-import-vats", {
      date: "2026-05-09", purchaseInvoiceId: inv.id, currencyCode: "USD",
      foreignAmount: 100, exchangeRate: 16000, taxExchangeRate: 16500, vatRate: 11,
      pph22: true, hasApi: true,
    });
    expect(kmk.status, JSON.stringify(kmk.body)).toBe(201);
    expect(kmk.body.exchangeRate).toBe("16000.0000");
    expect(kmk.body.taxExchangeRate).toBe("16500.0000");
    expect(kmk.body.dpp).toBe("1650000.0000"); // 100 x 16.500 (KMK)
    expect(kmk.body.vatAmount).toBe("181500.0000"); // 1.650.000 x 11%
    expect(kmk.body.pph22Rate).toBe("2.5000");
    expect(kmk.body.pph22Amount).toBe("41250.0000"); // 1.650.000 x 2,5%
    expect((await balanceOf(s, "1150")) - before1150).toBeCloseTo(181500, 2);
    expect((await balanceOf(s, "2100")) - before2100).toBeCloseTo(-181500, 2);
    expect((await balanceOf(s, "1300")) - before1300).toBeCloseTo(41250, 2);
    expect((await balanceOf(s, "2200")) - before2200).toBeCloseTo(-41250, 2);

    // Daftar + laporan PPh 22 impor memuat taxExchangeRate & DPP KMK
    const list = await api(s, "/purchase-import-vats");
    const row = (list.body.data as any[]).find((x) => x.id === kmk.body.id);
    expect(row.taxExchangeRate).toBe("16500.0000");
    const rep = await api(s, "/reports/pph22-import");
    const repRow = (rep.body.rows as any[]).find((x) => x.number === kmk.body.number);
    expect(repRow.taxExchangeRate).toBe("16500.0000");
    expect(repRow.dpp).toBe("1650000.0000");

    // Kurs pajak tidak sah ditolak
    const zero = await api(s, "/purchase-import-vats", {
      date: "2026-05-10", purchaseInvoiceId: inv.id, foreignAmount: 100,
      exchangeRate: 16000, taxExchangeRate: 0, vatRate: 11,
    });
    expect(zero.status).toBe(400);
    const neg = await api(s, "/purchase-import-vats", {
      date: "2026-05-10", purchaseInvoiceId: inv.id, foreignAmount: 100,
      exchangeRate: 16000, taxExchangeRate: -5, vatRate: 11,
    });
    expect(neg.status).toBe(400);
  });
});
