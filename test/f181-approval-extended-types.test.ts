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

interface OwnerCtx {
  token: string;
  companyId: string;
  api: (path: string, opts?: { body?: unknown; method?: string }) => ReturnType<typeof call>;
}

async function setup(): Promise<OwnerCtx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f181-${randomUUID()}@example.com`, password: "secret123", companyName: "F181 Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (path: string, opts: { body?: unknown; method?: string } = {}) =>
    call(`/api/v1${path}`, {
      token,
      companyId,
      body: opts.body,
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    });
  return { token, companyId, api };
}

type OpApi = (path: string, opts?: { body?: unknown; method?: string }) => ReturnType<typeof call>;

async function makeOperator(s: OwnerCtx): Promise<OpApi> {
  const group = await s.api("/access-groups", { body: { name: "Ops F181" } });
  expect(group.status, JSON.stringify(group.body)).toBe(201);
  const perms = await s.api(`/access-groups/${group.body.id}/permissions`, {
    method: "PUT",
    body: {
      permissions: {
        sales: true,
        purchasing: true,
        inventory: true,
        manufacturing: true,
      },
    },
  });
  expect(perms.status, JSON.stringify(perms.body)).toBe(200);
  const email = `op-${randomUUID()}@example.com`;
  const reg = await call("/api/v1/auth/register", {
    body: { email, password: "secret123", companyName: "Op Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const invite = await s.api(`/companies/${s.companyId}/users`, {
    body: { email, role: "OPERATOR", groupId: group.body.id },
  });
  expect(invite.status, JSON.stringify(invite.body)).toBe(201);
  const login = await call("/api/v1/auth/login", {
    body: { email, password: "secret123", companyId: s.companyId },
  });
  expect(login.status, JSON.stringify(login.body)).toBe(201);
  const token = login.body.token as string;
  return (path: string, opts: { body?: unknown; method?: string } = {}) =>
    call(`/api/v1${path}`, {
      token,
      companyId: s.companyId,
      body: opts.body,
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    });
}

const NEW_TYPES = [
  "sales_quote",
  "price_adjustment",
  "purchase_requisition",
  "work_order",
  "material_issue",
  "finished_goods_receipt",
];

async function enable(s: OwnerCtx, entityTypes: string[]) {
  const r = await s.api("/approval-setting", {
    method: "PUT",
    body: { enabled: true, entityTypes },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}

async function approve(s: OwnerCtx, approvalId: string) {
  const r = await s.api(`/approvals/${approvalId}/approve`, { body: {} });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  expect(r.body.status).toBe("APPROVED");
  expect(r.body.entityId).toBeTruthy();
  return r.body as { id: string; entityId: string; journalId: string | null };
}

async function makeItem(s: OwnerCtx, code: string, name = code) {
  const r = await s.api("/items", { body: { code, name, unit: "PCS", sellingPrice: "5000" } });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string };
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

describe("F181: persetujuan untuk penawaran, penyesuaian harga, permintaan barang, dan produksi", () => {
  it("setting menyediakan 22 jenis transaksi termasuk 6 jenis baru", async () => {
    const s = await setup();
    const setting = await s.api("/approval-setting");
    expect(setting.status).toBe(200);
    for (const t of NEW_TYPES) expect(setting.body.availableEntityTypes).toContain(t);
    expect(setting.body.availableEntityTypes.length).toBe(22);
  });

  it("penawaran penjualan & penyesuaian harga menunggu persetujuan", async () => {
    const s = await setup();
    const op = await makeOperator(s);
    const item = await makeItem(s, "BRG-F181");
    const cat = await s.api("/sales-categories", { body: { code: "GROSIR", name: "Kategori Grosir" } });
    expect(cat.status, JSON.stringify(cat.body)).toBe(201);

    // owner bypasses approval
    const direct = await s.api("/quotations", {
      body: { date: "2026-06-01", customerName: "PT Langsung", lines: [{ description: "Jasa", qty: "1", unitPrice: "1000" }] },
    });
    expect(direct.status, JSON.stringify(direct.body)).toBe(201);
    expect((await s.api("/quotations")).body.data.length).toBe(1);

    await enable(s, ["sales_quote"]);
    const reqQuote = await op("/quotations", {
      body: { date: "2026-06-02", customerName: "PT Antre", lines: [{ description: "Jasa", qty: "1", unitPrice: "2000" }] },
    });
    expect(reqQuote.status, JSON.stringify(reqQuote.body)).toBe(201);
    expect(reqQuote.body).toEqual({ approvalId: expect.any(String), status: "PENDING" });
    expect((await s.api("/quotations")).body.data.length).toBe(1);

    // validation runs before creating an approval request
    const badQuote = await op("/quotations", { body: { customerName: "Tanpa Tanggal", lines: [] } });
    expect(badQuote.status).toBe(400);

    const okQuote = await approve(s, reqQuote.body.approvalId);
    expect((await s.api(`/quotations/${okQuote.entityId}`)).status).toBe(200);
    expect((await s.api("/quotations")).body.data.length).toBe(2);

    await enable(s, ["price_adjustment"]);
    const reqPa = await op("/price-adjustments", {
      body: {
        date: "2026-06-03",
        salesCategoryId: cat.body.id,
        memo: "Harga grosir",
        lines: [{ itemId: item.id, newPrice: "9000", discountPercent: "10" }],
      },
    });
    expect(reqPa.status, JSON.stringify(reqPa.body)).toBe(201);
    expect(reqPa.body).toEqual({ approvalId: expect.any(String), status: "PENDING" });
    expect((await s.api("/price-adjustments")).body.data.length).toBe(0);
    const okPa = await approve(s, reqPa.body.approvalId);
    expect((await s.api(`/price-adjustments/${okPa.entityId}`)).status).toBe(200);
    expect((await s.api("/price-adjustments")).body.data.length).toBe(1);
  });

  it("permintaan barang menunggu persetujuan", async () => {
    const s = await setup();
    const op = await makeOperator(s);
    const item = await makeItem(s, "BRG-PR-F181");
    await enable(s, ["purchase_requisition"]);
    const body = {
      date: "2026-06-01",
      requestor: "Gudang",
      lines: [{ itemId: item.id, description: "Barang", qty: "5", unitPrice: "1000" }],
    };
    const req = await op("/purchase-requisitions", { body });
    expect(req.status, JSON.stringify(req.body)).toBe(201);
    expect(req.body).toEqual({ approvalId: expect.any(String), status: "PENDING" });
    expect((await s.api("/purchase-requisitions")).body.data.length).toBe(0);
    const ok = await approve(s, req.body.approvalId);
    expect((await s.api(`/purchase-requisitions/${ok.entityId}`)).status).toBe(200);
    expect((await s.api("/purchase-requisitions")).body.data.length).toBe(1);
  });

  it("pekerjaan pesanan, penambahan bahan baku & penyelesaian pesanan menunggu persetujuan", async () => {
    const s = await setup();
    const op = await makeOperator(s);
    const c1 = await makeItem(s, "C1-F181");
    const fg = await makeItem(s, "FG-F181");
    const wh = await s.api("/warehouses", { body: { name: "Gudang F181" } });
    expect(wh.status).toBe(201);
    const stock = await s.api("/item-adjustments", {
      body: { itemId: c1.id, warehouseId: wh.body.id, date: "2026-06-01", qty: "30", unitCost: "100000" },
    });
    expect(stock.status, JSON.stringify(stock.body)).toBe(201);
    const bom = await s.api("/boms", { body: { itemId: fg.id, qty: "1", lines: [{ itemId: c1.id, qty: "2" }] } });
    expect(bom.status, JSON.stringify(bom.body)).toBe(201);
    const mo = await s.api("/manufacturing-orders", { body: { date: "2026-06-02", bomId: bom.body.id, qty: "5" } });
    expect(mo.status, JSON.stringify(mo.body)).toBe(201);
    const conf = await s.api(`/manufacturing-orders/${mo.body.id}/confirm`, { body: {} });
    expect(conf.status, JSON.stringify(conf.body)).toBe(201);

    // work order gated
    await enable(s, ["work_order"]);
    const woBody = { moId: mo.body.id, date: "2026-06-03", qty: "5" };
    const reqWo = await op("/work-orders", { body: woBody });
    expect(reqWo.status, JSON.stringify(reqWo.body)).toBe(201);
    expect(reqWo.body).toEqual({ approvalId: expect.any(String), status: "PENDING" });
    expect((await s.api("/work-orders")).body.data.length).toBe(0);
    const okWo = await approve(s, reqWo.body.approvalId);
    const wo = await s.api(`/work-orders/${okWo.entityId}`);
    expect(wo.status, JSON.stringify(wo.body)).toBe(200);
    expect(wo.body.status).toBe("OPEN");

    // material issue gated
    await enable(s, ["material_issue"]);
    const miBody = { woId: wo.body.id, date: "2026-06-04", warehouseId: wh.body.id, lines: [{ itemId: c1.id, qty: "4" }] };
    const reqMi = await op("/material-issues", { body: miBody });
    expect(reqMi.status, JSON.stringify(reqMi.body)).toBe(201);
    expect(reqMi.body).toEqual({ approvalId: expect.any(String), status: "PENDING" });
    expect((await s.api("/material-issues")).body.data.length).toBe(0);
    const okMi = await approve(s, reqMi.body.approvalId);
    const miList = await s.api("/material-issues");
    expect(miList.body.data.some((m: any) => m.id === okMi.entityId)).toBe(true);

    // finished goods receipt gated
    await enable(s, ["finished_goods_receipt"]);
    const fgBody = { woId: wo.body.id, warehouseId: wh.body.id, date: "2026-06-05", qty: "4" };
    const reqFg = await op("/finished-goods-receipts", { body: fgBody });
    expect(reqFg.status, JSON.stringify(reqFg.body)).toBe(201);
    expect(reqFg.body).toEqual({ approvalId: expect.any(String), status: "PENDING" });
    expect((await s.api("/finished-goods-receipts")).body.data.length).toBe(0);
    const okFg = await approve(s, reqFg.body.approvalId);
    expect(okFg.journalId).toBeTruthy();
    const fgList = await s.api("/finished-goods-receipts");
    expect(fgList.body.data.some((r: any) => r.id === okFg.entityId)).toBe(true);
    const woAfter = await s.api(`/work-orders/${wo.body.id}`);
    expect(Number(woAfter.body.received_qty)).toBe(4);
  });
});
