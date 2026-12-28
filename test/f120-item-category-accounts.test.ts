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
  try {
    body = JSON.parse(text);
  } catch {
    /* non-json */
  }
  return { status: res.status, body };
}

interface Ctx {
  token: string;
  companyId: string;
  api: (path: string, body?: unknown, method?: string) => Promise<{ status: number; body: any }>;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f120${randomUUID()}@example.com`, password: "secret123", companyName: "Akun Kategori Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, {
      token,
      companyId,
      body,
      method: method ?? (body !== undefined ? "POST" : "GET"),
    });
  return { token, companyId, api };
}

async function account(s: Ctx, code: string, name: string, type: string) {
  const r = await s.api("/accounts", { code, name, type });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as any;
}

async function item(s: Ctx, categoryId?: string) {
  const r = await s.api("/items", {
    code: `IT-${randomUUID().slice(0, 8)}`,
    name: "Barang",
    unit: "PCS",
    sellingPrice: "5000",
    ...(categoryId ? { categoryId } : {}),
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as any;
}

async function warehouse(s: Ctx) {
  const r = await s.api("/warehouses", { name: `Gudang ${randomUUID().slice(0, 6)}` });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as any;
}

async function journal(s: Ctx, id: string) {
  const r = await s.api(`/journals/${id}`);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as any;
}

async function customAccounts(s: Ctx) {
  const sales = await account(s, "4110", "Penjualan Kategori", "REVENUE");
  const purchase = await account(s, "1320", "Pembelian Kategori", "ASSET");
  const inv = await account(s, "1310", "Persediaan Kategori", "ASSET");
  const cogs = await account(s, "5110", "HPP Kategori", "EXPENSE");
  return { sales, purchase, inv, cogs };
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

describe("F120 akun per kategori barang", () => {
  it("menyimpan 4 akun kategori barang dan memvalidasinya", async () => {
    const s = await setup();
    const a = await customAccounts(s);

    const created = await s.api("/categories", {
      kind: "ITEM",
      name: "Elektronik",
      salesAccountId: a.sales.id,
      purchaseAccountId: a.purchase.id,
      inventoryAccountId: a.inv.id,
      cogsAccountId: a.cogs.id,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.salesAccountCode).toBe("4110");
    expect(created.body.purchaseAccountCode).toBe("1320");
    expect(created.body.inventoryAccountCode).toBe("1310");
    expect(created.body.cogsAccountCode).toBe("5110");

    const badId = await s.api("/categories", {
      kind: "ITEM",
      name: "Kategori X",
      salesAccountId: randomUUID(),
    });
    expect(badId.status).toBe(400);
    expect(badId.body.message).toBe("Account not found");

    const badType = await s.api("/categories", { kind: "ITEM", name: "Kategori Y", cogsAccountId: "abc" });
    expect(badType.status).toBe(400);
    expect(badType.body.message).toBe("Invalid account");

    const renamed = await s.api(`/categories/${created.body.id}`, { name: "Elektronik Baru" }, "PUT");
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect(renamed.body.name).toBe("Elektronik Baru");
    expect(renamed.body.salesAccountId).toBe(a.sales.id);
    expect(renamed.body.cogsAccountId).toBe(a.cogs.id);

    const cleared = await s.api(`/categories/${created.body.id}`, { salesAccountId: null }, "PUT");
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    expect(cleared.body.salesAccountId).toBeNull();
    expect(cleared.body.purchaseAccountId).toBe(a.purchase.id);

    const listed = await s.api("/categories?kind=ITEM");
    expect(listed.status).toBe(200);
    const found = (listed.body.data as any[]).find((c) => c.id === created.body.id);
    expect(found.inventoryAccountCode).toBe("1310");
    expect(found.cogsAccountCode).toBe("5110");
  });

  it("penyesuaian & pengiriman memakai akun persediaan, penjualan, HPP per kategori", async () => {
    const s = await setup();
    const a = await customAccounts(s);
    const cat = await s.api("/categories", {
      kind: "ITEM",
      name: "Elektronik",
      salesAccountId: a.sales.id,
      inventoryAccountId: a.inv.id,
      cogsAccountId: a.cogs.id,
    });
    expect(cat.status, JSON.stringify(cat.body)).toBe(201);
    const wh = await warehouse(s);
    const itCat = await item(s, cat.body.id);
    const itPlain = await item(s);

    const adj1 = await s.api("/item-adjustments", {
      date: "2026-03-01",
      itemId: itCat.id,
      warehouseId: wh.id,
      qty: "5",
      unitCost: "1000",
    });
    expect(adj1.status, JSON.stringify(adj1.body)).toBe(201);
    const jAdj = await journal(s, adj1.body.journalId);
    const adjLines = jAdj.lines as { code: string; debit: string; credit: string }[];
    expect(adjLines.find((l) => l.code === "1310")!.debit).toBe("5000.0000");
    expect(adjLines.some((l) => l.code === "1300")).toBe(false);

    const adj2 = await s.api("/item-adjustments", {
      date: "2026-03-01",
      itemId: itPlain.id,
      warehouseId: wh.id,
      qty: "5",
      unitCost: "2000",
    });
    expect(adj2.status, JSON.stringify(adj2.body)).toBe(201);

    const so = await s.api("/sales-orders", {
      date: "2026-03-03",
      customerName: "Pelanggan A",
      lines: [
        { description: "Barang Kategori", qty: "2", unitPrice: "10000", itemId: itCat.id },
        { description: "Barang Biasa", qty: "1", unitPrice: "5000", itemId: itPlain.id },
      ],
    });
    expect(so.status, JSON.stringify(so.body)).toBe(201);
    await s.api(`/sales-orders/${so.body.id}/confirm`, {}, "POST");
    const detail = await s.api(`/sales-orders/${so.body.id}`);
    const soLines = detail.body.lines as { id: string; description: string }[];
    const d = await s.api("/deliveries", {
      soId: so.body.id,
      date: "2026-03-04",
      lines: [
        { soLineId: soLines.find((l) => l.description === "Barang Kategori")!.id, qty: "2", warehouseId: wh.id },
        { soLineId: soLines.find((l) => l.description === "Barang Biasa")!.id, qty: "1", warehouseId: wh.id },
      ],
    });
    expect(d.status, JSON.stringify(d.body)).toBe(201);
    const j = await journal(s, d.body.journalId);
    const lines = j.lines as { code: string; debit: string; credit: string }[];
    expect(lines.find((l) => l.code === "1190")!.debit).toBe("25000.0000");
    expect(lines.find((l) => l.code === "4110")!.credit).toBe("20000.0000");
    expect(lines.find((l) => l.code === "4100")!.credit).toBe("5000.0000");
    expect(lines.find((l) => l.code === "5110")!.debit).toBe("2000.0000");
    expect(lines.find((l) => l.code === "1310")!.credit).toBe("2000.0000");
    expect(lines.find((l) => l.code === "5100")!.debit).toBe("2000.0000");
    expect(lines.find((l) => l.code === "1300")!.credit).toBe("2000.0000");
  });

  it("faktur penjualan membagi kredit penjualan per kategori secara proporsional setelah diskon", async () => {
    const s = await setup();
    const a = await customAccounts(s);
    const cat = await s.api("/categories", {
      kind: "ITEM",
      name: "Elektronik",
      salesAccountId: a.sales.id,
    });
    expect(cat.status, JSON.stringify(cat.body)).toBe(201);
    const itCat = await item(s, cat.body.id);
    const itPlain = await item(s);

    const si = await s.api("/sales-invoices", {
      date: "2026-03-05",
      customerName: "Pelanggan A",
      discountAmount: "3000",
      lines: [
        { description: "Barang Kategori", qty: "2", unitPrice: "10000", itemId: itCat.id },
        { description: "Barang Biasa", qty: "1", unitPrice: "10000", itemId: itPlain.id },
      ],
    });
    expect(si.status, JSON.stringify(si.body)).toBe(201);
    const j = await journal(s, si.body.journalId);
    const lines = j.lines as { code: string; debit: string; credit: string }[];
    expect(lines.find((l) => l.code === "1200")!.debit).toBe("27000.0000");
    expect(lines.find((l) => l.code === "4110")!.credit).toBe("18000.0000");
    expect(lines.find((l) => l.code === "4100")!.credit).toBe("9000.0000");
  });

  it("faktur pembelian memakai akun pembelian per kategori dengan fallback akun modul", async () => {
    const s = await setup();
    const a = await customAccounts(s);
    const cat = await s.api("/categories", {
      kind: "ITEM",
      name: "Elektronik",
      purchaseAccountId: a.purchase.id,
    });
    expect(cat.status, JSON.stringify(cat.body)).toBe(201);
    const itCat = await item(s, cat.body.id);
    const itPlain = await item(s);

    const pi = await s.api("/purchase-invoices", {
      date: "2026-03-06",
      supplierName: "Supplier A",
      lines: [
        { description: "Barang Kategori", qty: "3", unitPrice: "2000", itemId: itCat.id },
        { description: "Barang Biasa", qty: "1", unitPrice: "1000", itemId: itPlain.id },
      ],
    });
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);
    const j = await journal(s, pi.body.journalId);
    const lines = j.lines as { code: string; debit: string; credit: string }[];
    expect(lines.find((l) => l.code === "1320")!.debit).toBe("6000.0000");
    expect(lines.find((l) => l.code === "1300")!.debit).toBe("1000.0000");
    expect(lines.find((l) => l.code === "2100")!.credit).toBe("7000.0000");
  });
});
