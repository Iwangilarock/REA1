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
    body: { email: `f113${randomUUID()}@example.com`, password: "secret123", companyName: "Preferensi Akun Co" },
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

async function item(s: Ctx) {
  const r = await s.api("/items", {
    code: `IT-${randomUUID().slice(0, 8)}`,
    name: "Barang",
    unit: "PCS",
    sellingPrice: "5000",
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
  await account(s, "1399", "Persediaan Lain", "ASSET");
  await account(s, "5199", "HPP Lain", "EXPENSE");
  await account(s, "5998", "Selisih Persediaan Lain", "EXPENSE");
  const inv = await s.api("/module-preferences/inventory", { inventoryAccount: "1399" }, "PUT");
  expect(inv.status, JSON.stringify(inv.body)).toBe(200);
  const acc = await s.api(
    "/module-preferences/accounting",
    { cogsAccount: "5199", roundingDifferenceAccount: "5998" },
    "PUT",
  );
  expect(acc.status, JSON.stringify(acc.body)).toBe(200);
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

describe("F113: preferensi akun persediaan & HPP dipakai di jurnal", () => {
  it("mengekspos inventoryAccount (1300) dan akun default accounting", async () => {
    const s = await setup();
    const inv = await s.api("/module-preferences/inventory");
    expect(inv.status, JSON.stringify(inv.body)).toBe(200);
    expect(inv.body.values.inventoryAccount).toBe("1300");
    expect(inv.body.fields.some((f: { key: string }) => f.key === "inventoryAccount")).toBe(true);

    const acc = await s.api("/module-preferences/accounting");
    expect(acc.body.values.cogsAccount).toBe("5100");
    expect(acc.body.values.roundingDifferenceAccount).toBe("5990");

    const bad = await s.api("/module-preferences/inventory", { inventoryAccount: "9999" }, "PUT");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Account code not found: 9999");
  });

  it("penyesuaian persediaan memakai akun persediaan & selisih dari preferensi", async () => {
    const s = await setup();
    await customAccounts(s);
    const it = await item(s);
    const wh = await warehouse(s);

    const adj = await s.api("/item-adjustments", {
      date: "2026-03-01",
      itemId: it.id,
      warehouseId: wh.id,
      qty: "5",
      unitCost: "1000",
    });
    expect(adj.status, JSON.stringify(adj.body)).toBe(201);
    const j = await journal(s, adj.body.journalId);
    const lines = j.lines as { code: string; debit: string; credit: string }[];
    expect(lines.find((l) => l.code === "1399")!.debit).toBe("5000.0000");
    expect(lines.find((l) => l.code === "5998")!.credit).toBe("5000.0000");
    expect(lines.some((l) => l.code === "1300")).toBe(false);
    expect(lines.some((l) => l.code === "5990")).toBe(false);
  });

  it("stok opname memakai akun persediaan & selisih dari preferensi", async () => {
    const s = await setup();
    await customAccounts(s);
    const it = await item(s);
    const wh = await warehouse(s);
    const adj = await s.api("/item-adjustments", {
      date: "2026-03-01",
      itemId: it.id,
      warehouseId: wh.id,
      qty: "5",
      unitCost: "1000",
    });
    expect(adj.status).toBe(201);

    const op = await s.api("/stock-opnames", {
      date: "2026-03-10",
      warehouseId: wh.id,
      itemIds: [it.id],
    });
    expect(op.status, JSON.stringify(op.body)).toBe(201);
    const counted = await s.api(`/stock-opnames/${op.body.id}/count`, {
      lines: [{ itemId: it.id, countedQty: "3" }],
    });
    expect(counted.status, JSON.stringify(counted.body)).toBe(201);
    const post = await s.api(`/stock-opnames/${op.body.id}/post`, {}, "POST");
    expect(post.status, JSON.stringify(post.body)).toBe(201);
    const jid = post.body.journals[0].id as string;
    const j = await journal(s, jid);
    const lines = j.lines as { code: string; debit: string; credit: string }[];
    expect(lines.find((l) => l.code === "5998")!.debit).toBe("2000.0000");
    expect(lines.find((l) => l.code === "1399")!.credit).toBe("2000.0000");
  });

  it("jurnal HPP pengiriman memakai cogsAccount & inventoryAccount dari preferensi", async () => {
    const s = await setup();
    await customAccounts(s);
    const it = await item(s);
    const wh = await warehouse(s);
    const adj = await s.api("/item-adjustments", {
      date: "2026-03-01",
      itemId: it.id,
      warehouseId: wh.id,
      qty: "5",
      unitCost: "1000",
    });
    expect(adj.status).toBe(201);

    const so = await s.api("/sales-orders", {
      date: "2026-03-03",
      customerName: "Pelanggan A",
      lines: [{ description: "Barang", qty: "2", unitPrice: "10000", itemId: it.id }],
    });
    expect(so.status, JSON.stringify(so.body)).toBe(201);
    await s.api(`/sales-orders/${so.body.id}/confirm`, {}, "POST");
    const detail = await s.api(`/sales-orders/${so.body.id}`);
    const lineId = (detail.body.lines as { id: string }[])[0].id;
    const d = await s.api("/deliveries", {
      soId: so.body.id,
      date: "2026-03-04",
      lines: [{ soLineId: lineId, qty: "2", warehouseId: wh.id }],
    });
    expect(d.status, JSON.stringify(d.body)).toBe(201);
    const j = await journal(s, d.body.journalId);
    const lines = j.lines as { code: string; debit: string; credit: string }[];
    expect(lines.find((l) => l.code === "5199")!.debit).toBe("2000.0000");
    expect(lines.find((l) => l.code === "1399")!.credit).toBe("2000.0000");
    expect(lines.find((l) => l.code === "1190")!.debit).toBe("20000.0000");
    expect(lines.find((l) => l.code === "4100")!.credit).toBe("20000.0000");
    expect(lines.some((l) => l.code === "5100" || l.code === "1300")).toBe(false);
  });
});
