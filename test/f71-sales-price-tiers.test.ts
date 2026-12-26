import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";

let app: INestApplication;
let base: string;

async function call(path: string, opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.companyId) headers["X-Company-Id"] = opts.companyId;
  const method = opts.method ?? (opts.body ? "POST" : "GET");
  const res = await fetch(base + path, { method, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

interface Ctx { token: string; companyId: string; itemA: string; itemZero: string; categoryId: string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f71${randomUUID()}@example.com`, password: "secret123", companyName: "F71 Price Tiers" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const mkItem = async (code: string, price: string) => {
    const r = await call("/api/v1/items", {
      token, companyId,
      body: { code, name: `Barang ${code}`, unit: "PCS", sellingPrice: price },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.id as string;
  };
  const itemA = await mkItem("BRG-A", "100000");
  const itemZero = await mkItem("BRG-Z", "0");
  const cat = await call("/api/v1/sales-categories", {
    token, companyId, body: { code: "GROSIR", name: "Kategori GROSIR" },
  });
  expect(cat.status, JSON.stringify(cat.body)).toBe(201);
  return { token, companyId, itemA, itemZero, categoryId: cat.body.id as string };
}

function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

async function addTier(s: Ctx, itemId: string, tierType: string, minQty: string, unitPrice: string) {
  const r = await api(s, "/price-tiers", { itemId, tierType, minQty, unitPrice });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}

async function invoiceLines(s: Ctx, invId: string) {
  const r = await api(s, `/sales-invoices/${invId}`);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const out: Record<string, any> = {};
  for (const l of r.body.lines as any[]) out[l.description] = l;
  return out;
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
});

afterAll(async () => { await app.close(); });

describe("F71 harga grosir per kuantitas otomatis di faktur penjualan", () => {
  it("memilih tier SALES sesuai qty, fallback harga jual master", async () => {
    const s = await setup();
    await addTier(s, s.itemA, "SALES", "5", "95000");
    await addTier(s, s.itemA, "SALES", "10", "90000");
    // tier PURCHASE harus diabaikan untuk penjualan
    await addTier(s, s.itemA, "PURCHASE", "5", "40000");

    const inv = await api(s, "/sales-invoices", {
      date: "2026-05-01",
      customerName: "PT Grosir F71",
      lines: [
        { itemId: s.itemA, description: "qty-3", qty: 3 },
        { itemId: s.itemA, description: "qty-5", qty: 5 },
        { itemId: s.itemA, description: "qty-10", qty: 10 },
        { itemId: s.itemA, description: "qty-12", qty: 12 },
      ],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    const l = await invoiceLines(s, inv.body.id);
    expect(l["qty-3"].unit_price).toBe("100000.0000");
    expect(Number(l["qty-3"].amount)).toBeCloseTo(300000, 0);
    expect(l["qty-5"].unit_price).toBe("95000.0000");
    expect(Number(l["qty-5"].amount)).toBeCloseTo(475000, 0);
    expect(l["qty-10"].unit_price).toBe("90000.0000");
    expect(Number(l["qty-10"].amount)).toBeCloseTo(900000, 0);
    expect(l["qty-12"].unit_price).toBe("90000.0000");
    expect(Number(l["qty-12"].amount)).toBeCloseTo(1080000, 0);
    // total = 300000 + 475000 + 900000 + 1080000
    expect(inv.body.total).toBe("2755000.0000");
  });

  it("harga eksplisit pada baris menimpa tier", async () => {
    const s = await setup();
    await addTier(s, s.itemA, "SALES", "10", "90000");
    const inv = await api(s, "/sales-invoices", {
      date: "2026-05-01",
      customerName: "PT Override F71",
      lines: [
        { itemId: s.itemA, description: "override", qty: 10, unitPrice: "80000" },
        { itemId: s.itemA, description: "auto", qty: 10 },
      ],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    const l = await invoiceLines(s, inv.body.id);
    expect(l["override"].unit_price).toBe("80000.0000");
    expect(Number(l["override"].amount)).toBeCloseTo(800000, 0);
    expect(l["auto"].unit_price).toBe("90000.0000");
    expect(Number(l["auto"].amount)).toBeCloseTo(900000, 0);
  });

  it("tanpa harga kategori, tier SALES dipakai dan diskon kategori tetap diterapkan", async () => {
    const s = await setup();
    await addTier(s, s.itemA, "SALES", "10", "90000");
    const adj = await api(s, "/price-adjustments", {
      date: "2026-05-01", salesCategoryId: s.categoryId,
      lines: [{ itemId: s.itemA, discountPercent: "10" }],
    });
    expect(adj.status, JSON.stringify(adj.body)).toBe(201);

    const inv = await api(s, "/sales-invoices", {
      date: "2026-05-02",
      customerName: "PT Kategori F71",
      salesCategoryId: s.categoryId,
      lines: [{ itemId: s.itemA, description: "gabung", qty: 10 }],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    // tier 90000 x 10 = 900000, diskon kategori 10% = 90000 → 810000
    expect(inv.body.total).toBe("810000.0000");
    const l = await invoiceLines(s, inv.body.id);
    expect(l["gabung"].unit_price).toBe("90000.0000");
    expect(Number(l["gabung"].amount)).toBeCloseTo(810000, 0);
  });

  it("harga penyesuaian kategori menang atas tier; barang tanpa harga apa pun tetap ditolak", async () => {
    const s = await setup();
    await addTier(s, s.itemA, "SALES", "10", "90000");
    const adj = await api(s, "/price-adjustments", {
      date: "2026-05-01", salesCategoryId: s.categoryId,
      lines: [{ itemId: s.itemA, newPrice: "88000", discountPercent: "0" }],
    });
    expect(adj.status, JSON.stringify(adj.body)).toBe(201);
    const inv = await api(s, "/sales-invoices", {
      date: "2026-05-02",
      customerName: "PT Kategori F71",
      salesCategoryId: s.categoryId,
      lines: [{ itemId: s.itemA, description: "kategori", qty: 10 }],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    expect(inv.body.total).toBe("880000.0000");

    const rejected = await api(s, "/sales-invoices", {
      date: "2026-05-02",
      customerName: "PT Tanpa Harga",
      lines: [{ itemId: s.itemZero, description: "nol", qty: 1 }],
    });
    expect(rejected.status).toBe(400);
    expect(String(rejected.body.message || "")).toContain("unitPrice required");
  });
});
