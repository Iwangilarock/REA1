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

interface Ctx { token: string; companyId: string; itemA: string; itemB: string; itemZero: string; categoryId: string; category2Id: string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f70${randomUUID()}@example.com`, password: "secret123", companyName: "F70 Price Adjustment" },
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
  const itemB = await mkItem("BRG-B", "50000");
  const itemZero = await mkItem("BRG-Z", "0");
  const mkCat = async (code: string) => {
    const r = await call("/api/v1/sales-categories", {
      token, companyId, body: { code, name: `Kategori ${code}` },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body.id as string;
  };
  const categoryId = await mkCat("GROSIR");
  const category2Id = await mkCat("RETAIL");
  return { token, companyId, itemA, itemB, itemZero, categoryId, category2Id };
}

function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

async function balanceOf(s: Ctx, code: string): Promise<number> {
  const tb = await api(s, "/reports/trial-balance");
  const row = ((tb.body.lines ?? []) as any[]).find((r) => r.code === code);
  return row ? Number(row.balance) : 0;
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
});

afterAll(async () => { await app.close(); });

describe("F70 penyesuaian harga/diskon per kategori penjualan", () => {
  it("membuat, membaca, mendaftar, menghapus penyesuaian harga/diskon", async () => {
    const s = await setup();
    const r = await api(s, "/price-adjustments", {
      date: "2026-04-01",
      salesCategoryId: s.categoryId,
      memo: "Harga grosir April",
      lines: [
        { itemId: s.itemA, newPrice: "90000", discountPercent: "10" },
        { itemId: s.itemB, discountPercent: "5" },
      ],
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.number).toMatch(/^PA-\d{6}$/);
    expect(r.body.salesCategoryId).toBe(s.categoryId);
    expect(r.body.salesCategoryName).toBe("Kategori GROSIR");
    expect(r.body.lines).toHaveLength(2);
    const lineA = r.body.lines.find((l: any) => l.itemId === s.itemA);
    expect(lineA.newPrice).toBe("90000.0000");
    expect(lineA.discountPercent).toBe("10.0000");
    expect(lineA.itemCode).toBe("BRG-A");
    const lineB = r.body.lines.find((l: any) => l.itemId === s.itemB);
    expect(lineB.newPrice).toBeNull();
    expect(lineB.discountPercent).toBe("5.0000");

    const list = await api(s, "/price-adjustments");
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);

    const detail = await api(s, `/price-adjustments/${r.body.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.memo).toBe("Harga grosir April");

    const del = await api(s, `/price-adjustments/${r.body.id}`, undefined, "DELETE");
    expect(del.status).toBe(200);
    expect(del.body.deleted).toBe(true);
    const after = await api(s, "/price-adjustments");
    expect(after.body.data).toHaveLength(0);
    const gone = await api(s, `/price-adjustments/${r.body.id}`);
    expect(gone.status).toBe(404);
  });

  it("validasi: kategori/barang tidak ada, baris duplikat, diskon > 100, baris kosong", async () => {
    const s = await setup();
    const badCat = await api(s, "/price-adjustments", {
      date: "2026-04-01", salesCategoryId: randomUUID(), lines: [{ itemId: s.itemA, newPrice: "1000" }],
    });
    expect(badCat.status).toBe(404);
    const badItem = await api(s, "/price-adjustments", {
      date: "2026-04-01", salesCategoryId: s.categoryId, lines: [{ itemId: randomUUID(), newPrice: "1000" }],
    });
    expect(badItem.status).toBe(404);
    const dup = await api(s, "/price-adjustments", {
      date: "2026-04-01", salesCategoryId: s.categoryId,
      lines: [{ itemId: s.itemA, newPrice: "1000" }, { itemId: s.itemA, discountPercent: "5" }],
    });
    expect(dup.status).toBe(400);
    const over = await api(s, "/price-adjustments", {
      date: "2026-04-01", salesCategoryId: s.categoryId, lines: [{ itemId: s.itemA, discountPercent: "101" }],
    });
    expect(over.status).toBe(400);
    const emptyLine = await api(s, "/price-adjustments", {
      date: "2026-04-01", salesCategoryId: s.categoryId, lines: [{ itemId: s.itemA }],
    });
    expect(emptyLine.status).toBe(400);
    const noLines = await api(s, "/price-adjustments", {
      date: "2026-04-01", salesCategoryId: s.categoryId, lines: [],
    });
    expect(noLines.status).toBe(400);
    const noDate = await api(s, "/price-adjustments", {
      salesCategoryId: s.categoryId, lines: [{ itemId: s.itemA, newPrice: "1000" }],
    });
    expect(noDate.status).toBe(400);
  });

  it("effective mengambil penyesuaian terbaru per kategori & barang", async () => {
    const s = await setup();
    const first = await api(s, "/price-adjustments", {
      date: "2026-04-01", salesCategoryId: s.categoryId,
      lines: [{ itemId: s.itemA, newPrice: "90000", discountPercent: "10" }],
    });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    const second = await api(s, "/price-adjustments", {
      date: "2026-04-10", salesCategoryId: s.categoryId,
      lines: [{ itemId: s.itemA, newPrice: "85000", discountPercent: "20" }],
    });
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    // kategori lain tidak terpengaruh
    const other = await api(s, "/price-adjustments", {
      date: "2026-04-20", salesCategoryId: s.category2Id,
      lines: [{ itemId: s.itemA, newPrice: "120000", discountPercent: "5" }],
    });
    expect(other.status).toBe(201);

    const eff = await api(s, `/price-adjustments/effective?salesCategoryId=${s.categoryId}&itemId=${s.itemA}`);
    expect(eff.status, JSON.stringify(eff.body)).toBe(200);
    expect(eff.body.adjustmentId).toBe(second.body.id);
    expect(eff.body.unitPrice).toBe("85000.0000");
    expect(eff.body.discountPercent).toBe("20.0000");
    expect(eff.body.sellingPrice).toBe("100000.0000");

    // barang tanpa penyesuaian → harga jual master, diskon 0
    const noAdj = await api(s, `/price-adjustments/effective?salesCategoryId=${s.categoryId}&itemId=${s.itemB}`);
    expect(noAdj.status, JSON.stringify(noAdj.body)).toBe(200);
    expect(noAdj.body.adjustmentId).toBeNull();
    expect(noAdj.body.unitPrice).toBe("50000.0000");
    expect(noAdj.body.discountPercent).toBe("0.0000");

    const missing = await api(s, `/price-adjustments/effective?salesCategoryId=${s.categoryId}`);
    expect(missing.status).toBe(400);
  });

  it("faktur penjualan memakai harga & diskon penyesuaian bila baris tidak diisi, jurnal berimbang", async () => {
    const s = await setup();
    const adj = await api(s, "/price-adjustments", {
      date: "2026-04-01", salesCategoryId: s.categoryId,
      lines: [{ itemId: s.itemA, newPrice: "90000", discountPercent: "10" }],
    });
    expect(adj.status, JSON.stringify(adj.body)).toBe(201);

    const inv = await api(s, "/sales-invoices", {
      date: "2026-04-05",
      customerName: "PT Grosir F70",
      salesCategoryId: s.categoryId,
      lines: [{ itemId: s.itemA, description: "Barang A", qty: 2 }],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    // harga 90000 x 2 = 180000, diskon 10% = 18000 → total 162000
    expect(inv.body.total).toBe("162000.0000");
    expect(await balanceOf(s, "1200")).toBeCloseTo(162000, 0);
    expect(await balanceOf(s, "4100")).toBeCloseTo(-162000, 0);

    const saved = await api(s, `/sales-invoices/${inv.body.id}`);
    expect(saved.body.lines).toHaveLength(1);
    expect(saved.body.lines[0].unit_price).toBe("90000.0000");
    expect(Number(saved.body.lines[0].amount)).toBeCloseTo(162000, 0);
    expect(Number(saved.body.lines[0].discount ?? saved.body.lines[0].discount_amount ?? 0)).toBeCloseTo(18000, 0);
  });

  it("harga/diskon eksplisit pada baris faktur menimpa penyesuaian", async () => {
    const s = await setup();
    const adj = await api(s, "/price-adjustments", {
      date: "2026-04-01", salesCategoryId: s.categoryId,
      lines: [{ itemId: s.itemA, newPrice: "90000", discountPercent: "10" }],
    });
    expect(adj.status, JSON.stringify(adj.body)).toBe(201);

    const inv = await api(s, "/sales-invoices", {
      date: "2026-04-05",
      customerName: "PT Override F70",
      salesCategoryId: s.categoryId,
      lines: [
        { itemId: s.itemA, description: "Override harga", qty: 1, unitPrice: "100000" },
        { itemId: s.itemA, description: "Override diskon", qty: 1, unitPrice: "90000", discount: "5000" },
      ],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    // baris 1: harga 100000 (eksplisit), diskon tetap dari penyesuaian 10% = 10000 → 90000
    // baris 2: diskon eksplisit 5000 (bukan 10% = 9000) → 85000
    expect(inv.body.total).toBe("175000.0000");
    const saved = await api(s, `/sales-invoices/${inv.body.id}`);
    const l1 = saved.body.lines.find((l: any) => l.description === "Override harga");
    const l2 = saved.body.lines.find((l: any) => l.description === "Override diskon");
    expect(l1.unit_price).toBe("100000.0000");
    expect(Number(l1.amount)).toBeCloseTo(90000, 0);
    expect(Number(l2.amount)).toBeCloseTo(85000, 0);
  });

  it("tanpa kategori penjualan, baris tanpa unitPrice memakai harga jual master; barang tanpa harga jual ditolak", async () => {
    const s = await setup();
    const inv = await api(s, "/sales-invoices", {
      date: "2026-04-05",
      customerName: "PT Tanpa Kategori",
      lines: [{ itemId: s.itemA, description: "Barang A", qty: 1 }],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    expect(inv.body.total).toBe("100000.0000");
    const rejected = await api(s, "/sales-invoices", {
      date: "2026-04-05",
      customerName: "PT Tanpa Kategori",
      lines: [{ itemId: s.itemZero, description: "Barang Z", qty: 1 }],
    });
    expect(rejected.status).toBe(400);
    expect(String(rejected.body.message || "")).toContain("unitPrice required");
  });
});
