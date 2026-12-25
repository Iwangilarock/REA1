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
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

interface Ctx {
  token: string;
  companyId: string;
  itemId: string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f34${randomUUID()}@example.com`, password: "secret123", companyName: "F34 Sales Extras" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const item = await call("/api/v1/items", {
    token,
    companyId,
    body: { code: "BRG-34", name: "Barang F34", unit: "PCS", sellingPrice: "100000" },
  });
  expect(item.status, JSON.stringify(item.body)).toBe(201);
  return { token, companyId, itemId: item.body.id as string };
}

function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

async function balanceOf(s: Ctx, code: string): Promise<number> {
  const tb = await api(s, "/reports/trial-balance");
  const rows = (tb.body.lines ?? []) as any[];
  const row = rows.find((r) => r.code === code);
  return row ? Number(row.balance) : 0;
}

async function makeInvoices(s: Ctx) {
  const si = await api(s, "/sales-invoices", {
    date: "2026-02-01",
    customerName: "PT Pelanggan F34",
    lines: [{ itemId: s.itemId, description: "Barang F34", qty: 1, unitPrice: 100000 }],
  });
  expect(si.status, JSON.stringify(si.body)).toBe(201);
  const pi = await api(s, "/purchase-invoices", {
    date: "2026-02-01",
    supplierName: "PT Pemasok F34",
    lines: [{ itemId: s.itemId, description: "Barang F34", qty: 2, unitPrice: 100000 }],
  });
  expect(pi.status, JSON.stringify(pi.body)).toBe(201);
  return { salesId: si.body.id as string, purchaseId: pi.body.id as string };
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

describe("F34 tukar faktur, klaim pelanggan, pengepakan", () => {
  it("tukar faktur offset AP/AR, validasi total, void balik ke nol", async () => {
    const s = await setup();
    const { salesId, purchaseId } = await makeInvoices(s);
    expect(await balanceOf(s, "1200")).toBe(100000);
    expect(await balanceOf(s, "2100")).toBe(-200000);

    const over = await api(s, "/invoice-exchanges", {
      date: "2026-02-05",
      salesInvoiceId: salesId,
      purchaseInvoiceId: purchaseId,
      amount: "150000",
    });
    expect(over.status).toBe(400);

    const created = await api(s, "/invoice-exchanges", {
      date: "2026-02-05",
      salesInvoiceId: salesId,
      purchaseInvoiceId: purchaseId,
      amount: "60000",
      memo: "Tukar sebagian",
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.number).toMatch(/^IFX/);
    expect(created.body.status).toBe("POSTED");
    expect(await balanceOf(s, "1200")).toBe(40000);
    expect(await balanceOf(s, "2100")).toBe(-140000);

    const list = await api(s, "/invoice-exchanges");
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);

    const voided = await api(s, `/invoice-exchanges/${created.body.id}/void`, {});
    expect(voided.status, JSON.stringify(voided.body)).toBe(201);
    expect(voided.body.status).toBe("VOID");
    expect(await balanceOf(s, "1200")).toBe(100000);
    expect(await balanceOf(s, "2100")).toBe(-200000);
  });

  it("klaim pelanggan: credit note potong piutang, cash potong kas, void nol", async () => {
    const s = await setup();
    const { salesId } = await makeInvoices(s);

    const credit = await api(s, "/customer-claims", {
      date: "2026-02-06",
      customerName: "PT Pelanggan F34",
      salesInvoiceId: salesId,
      description: "Barang rusak",
      qty: 1,
      amount: "25000",
      settlement: "CREDIT_NOTE",
    });
    expect(credit.status, JSON.stringify(credit.body)).toBe(201);
    expect(credit.body.number).toMatch(/^CCL/);
    expect(credit.body.settlement).toBe("CREDIT_NOTE");
    expect(await balanceOf(s, "4210")).toBe(25000);
    expect(await balanceOf(s, "1200")).toBe(75000);
    expect(await balanceOf(s, "1100")).toBe(0);

    const cash = await api(s, "/customer-claims", {
      date: "2026-02-07",
      customerName: "PT Pelanggan F34",
      description: "Ganti ongkos",
      amount: "10000",
      settlement: "CASH",
    });
    expect(cash.status, JSON.stringify(cash.body)).toBe(201);
    expect(await balanceOf(s, "4210")).toBe(35000);
    expect(await balanceOf(s, "1100")).toBe(-10000);

    const list = await api(s, "/customer-claims");
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(2);

    const voided = await api(s, `/customer-claims/${credit.body.id}/void`, {});
    expect(voided.status, JSON.stringify(voided.body)).toBe(201);
    expect(voided.body.status).toBe("VOID");
    expect(await balanceOf(s, "4210")).toBe(10000);
    expect(await balanceOf(s, "1200")).toBe(100000);
  });

  it("pengepakan: buat draft, ubah, posting, void; tanpa jurnal", async () => {
    const s = await setup();
    const { salesId } = await makeInvoices(s);
    const created = await api(s, "/packings", {
      date: "2026-02-08",
      customerName: "PT Pelanggan F34",
      salesInvoiceId: salesId,
      address: "Jl. Uji 1, Jakarta",
      courier: "JNE",
      trackingNo: "JNE001",
      items: [{ itemId: s.itemId, description: "Barang F34", qty: 2, note: "1 karton" }],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.number).toMatch(/^PCK/);
    expect(created.body.status).toBe("DRAFT");
    expect(created.body.items).toHaveLength(1);
    expect(Number(created.body.items[0].qty)).toBe(2);

    const updated = await api(s, `/packings/${created.body.id}`, {
      courier: "SiCepat",
      items: [{ itemId: s.itemId, description: "Barang F34", qty: 3 }],
    }, "PATCH");
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.body.courier).toBe("SiCepat");
    expect(Number(updated.body.items[0].qty)).toBe(3);

    const posted = await api(s, `/packings/${created.body.id}/post`, {});
    expect(posted.status, JSON.stringify(posted.body)).toBe(201);
    expect(posted.body.status).toBe("POSTED");

    const editPosted = await api(s, `/packings/${created.body.id}`, { courier: "Lagi" }, "PATCH");
    expect(editPosted.status).toBe(400);

    const voided = await api(s, `/packings/${created.body.id}/void`, {});
    expect(voided.status, JSON.stringify(voided.body)).toBe(201);
    expect(voided.body.status).toBe("VOID");

    expect(await balanceOf(s, "1200")).toBe(100000);
    expect(await balanceOf(s, "2100")).toBe(-200000);

    const list = await api(s, "/packings");
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
  });
});
