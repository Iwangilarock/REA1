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
    body: { email: `dpopen${randomUUID()}@example.com`, password: "secret123", companyName: "DP Goods Co" },
  });
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const item = await call("/api/v1/items", {
    token,
    companyId,
    body: { code: "BRG-001", name: "Barang DP", unit: "PCS", sellingPrice: "500000" },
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

describe("F33 DP barang & saldo awal", () => {
  it("sales opening DP: Dr Laba Ditahan / Cr Uang Muka Penjualan, void ke nol", async () => {
    const s = await setup();
    const dp = await api(s, "/sales-down-payments", {
      date: "2026-01-01",
      customerName: "PT Lama",
      amount: "3000000",
      opening: true,
      memo: "Saldo awal DP",
    });
    expect(dp.status, JSON.stringify(dp.body)).toBe(201);
    expect(dp.body.kind).toBe("OPENING");
    expect(await balanceOf(s, "2130")).toBe(-3000000);
    expect(await balanceOf(s, "3200")).toBe(3000000);
    expect(await balanceOf(s, "1100")).toBe(0);

    const voided = await api(s, `/sales-down-payments/${dp.body.id}/void`, {});
    expect(voided.status, JSON.stringify(voided.body)).toBe(201);
    expect(await balanceOf(s, "2130")).toBe(0);
    expect(await balanceOf(s, "3200")).toBe(0);
  });

  it("sales DP with goods: Dr Persediaan / Cr Uang Muka Penjualan, detail memuat items", async () => {
    const s = await setup();
    const dp = await api(s, "/sales-down-payments", {
      date: "2026-02-01",
      customerName: "CV Barang",
      items: [{ itemId: s.itemId, description: "Barang DP", qty: "2", unitPrice: "500000" }],
    });
    expect(dp.status, JSON.stringify(dp.body)).toBe(201);
    expect(dp.body.kind).toBe("GOODS");
    expect(Number(dp.body.amount)).toBe(1000000);
    expect(await balanceOf(s, "1300")).toBe(1000000);
    expect(await balanceOf(s, "2130")).toBe(-1000000);

    const detail = await api(s, `/sales-down-payments/${dp.body.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.items).toHaveLength(1);
    expect(Number(detail.body.items[0].amount)).toBe(1000000);

    const voided = await api(s, `/sales-down-payments/${dp.body.id}/void`, {});
    expect(voided.status).toBe(201);
    expect(await balanceOf(s, "1300")).toBe(0);
    expect(await balanceOf(s, "2130")).toBe(0);
  });

  it("purchase opening DP + purchase DP with goods", async () => {
    const s = await setup();
    const open = await api(s, "/purchase-down-payments", {
      date: "2026-01-01",
      supplierName: "Supplier Lama",
      amount: "1500000",
      opening: true,
    });
    expect(open.status, JSON.stringify(open.body)).toBe(201);
    expect(open.body.kind).toBe("OPENING");
    expect(await balanceOf(s, "1250")).toBe(1500000);
    expect(await balanceOf(s, "3200")).toBe(-1500000);

    const goods = await api(s, "/purchase-down-payments", {
      date: "2026-02-01",
      supplierName: "Supplier Barang",
      items: [{ itemId: s.itemId, description: "Barang ke pemasok", qty: "3", unitPrice: "200000" }],
    });
    expect(goods.status, JSON.stringify(goods.body)).toBe(201);
    expect(goods.body.kind).toBe("GOODS");
    expect(Number(goods.body.amount)).toBe(600000);
    expect(await balanceOf(s, "1250")).toBe(2100000);
    expect(await balanceOf(s, "1300")).toBe(-600000);
  });

  it("cash DP tetap jalan dan kind CASH", async () => {
    const s = await setup();
    const dp = await api(s, "/sales-down-payments", { date: "2026-03-01", customerName: "PT Tunai", amount: "750000" });
    expect(dp.status, JSON.stringify(dp.body)).toBe(201);
    expect(dp.body.kind).toBe("CASH");
    expect(await balanceOf(s, "1100")).toBe(750000);
    expect(await balanceOf(s, "2130")).toBe(-750000);
  });
});
