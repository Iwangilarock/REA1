import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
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
  const method = opts.method ?? (opts.body !== undefined ? "POST" : "GET");
  const res = await fetch(base + path, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body };
}

interface Ctx {
  token: string;
  companyId: string;
  itemId: string;
  warehouseId: string;
}

let seq = 0;

async function setup(): Promise<Ctx> {
  seq += 1;
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f80-${seq}-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: `F80 ${seq}` },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const s: Ctx = { token: reg.body.token, companyId: reg.body.company.id, itemId: "", warehouseId: "" };
  const item = await api(s, "/items", { code: `ITM-F80-${seq}`, name: `Barang F80 ${seq}`, unit: "PCS", sellingPrice: "150" });
  expect(item.status, JSON.stringify(item.body)).toBe(201);
  s.itemId = item.body.id;
  const wh = await api(s, "/warehouses", { name: `Gudang F80 ${seq}` });
  expect(wh.status, JSON.stringify(wh.body)).toBe(201);
  s.warehouseId = wh.body.id;
  return s;
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

async function receiveFromPo(s: Ctx, qty: string, price: string, date = "2026-01-11") {
  const po = await api(s, "/purchase-orders", {
    date: "2026-01-10",
    supplierName: "Supplier F80",
    lines: [{ description: "Barang F80", qty, unitPrice: price, itemId: s.itemId }],
  });
  expect(po.status, JSON.stringify(po.body)).toBe(201);
  const conf = await api(s, `/purchase-orders/${po.body.id}/confirm`, {}, "POST");
  expect(conf.status, JSON.stringify(conf.body)).toBe(201);
  const detail = await api(s, `/purchase-orders/${po.body.id}`);
  const poLineId = detail.body.lines[0].id;
  const gr = await api(s, "/goods-receipts", {
    poId: po.body.id,
    date,
    warehouseId: s.warehouseId,
    lines: [{ poLineId, qty }],
  });
  expect(gr.status, JSON.stringify(gr.body)).toBe(201);
  return { poId: po.body.id as string, gr };
}

async function invoiceFromPo(s: Ctx, poId: string, qty: string, price: string, date = "2026-01-12") {
  return api(s, "/purchase-invoices", {
    date,
    supplierName: "Supplier F80",
    poId,
    taxAmount: "0",
    memo: "Tagihan F80",
    lines: [{ description: "Barang F80", qty, unitPrice: price, itemId: s.itemId }],
  });
}

async function journalOf(s: Ctx, journalId: string) {
  const j = await api(s, `/journals/${journalId}`);
  expect(j.status, JSON.stringify(j.body)).toBe(200);
  const lines = j.body.lines as { code: string; debit: string; credit: string }[];
  const line = (code: string) => lines.find((l) => l.code === code);
  return { lines, line, totalDebit: j.body.totalDebit as string, totalCredit: j.body.totalCredit as string };
}

async function itemPrice(s: Ctx): Promise<string> {
  const list = await api(s, "/items");
  expect(list.status).toBe(200);
  return list.body.data.find((x: any) => x.id === s.itemId).lastPurchasePrice as string;
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  if (app) await app.close();
});

describe("F80 preferensi pembelian: pembaruan harga/kuantitas penerimaan saat faktur", () => {
  it("preferensi pembelian memuat receiveUpdateMode ALWAYS dan akun selisih default 5100", async () => {
    const s = await setup();
    const list = await api(s, "/module-preferences");
    expect(list.status).toBe(200);
    const purchase = list.body.data.find((m: any) => m.module === "purchase");
    expect(purchase.values.receiveUpdateMode).toBe("ALWAYS");
    expect(purchase.values.purchaseDifferenceAccount).toBe("5100");
    const field = purchase.fields.find((f: any) => f.key === "receiveUpdateMode");
    expect(field.label).toBe("Perbarui Harga/Kuantitas Penerimaan saat Faktur Pembelian");

    const put = await api(s, "/module-preferences/purchase", { purchaseDifferenceAccount: "9999" }, "PUT");
    expect(put.status).toBe(400);
    const ok = await api(s, "/module-preferences/purchase", { purchaseDifferenceAccount: "5100" }, "PUT");
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  });

  it("ALWAYS: faktur lebih murah menyesuaikan persediaan dan harga beli terakhir item", async () => {
    const s = await setup();
    const { poId } = await receiveFromPo(s, "10", "120");
    expect(await itemPrice(s)).toBe("120.0000");

    const pi = await invoiceFromPo(s, poId, "10", "100");
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);
    expect(pi.body.priceDifference).toBe("-200.0000");

    const j = await journalOf(s, pi.body.journalId);
    expect(j.line("2150")!.debit).toBe("1200.0000");
    expect(j.line("1300")!.credit).toBe("200.0000");
    expect(j.line("2100")!.credit).toBe("1000.0000");
    expect(j.totalDebit).toBe(j.totalCredit);
    expect(await itemPrice(s)).toBe("100.0000");
  });

  it("ALWAYS: faktur lebih mahal diperbolehkan dan selisihnya menambah persediaan", async () => {
    const s = await setup();
    const { poId } = await receiveFromPo(s, "10", "100");
    const pi = await invoiceFromPo(s, poId, "10", "120");
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);
    expect(pi.body.priceDifference).toBe("200.0000");

    const j = await journalOf(s, pi.body.journalId);
    expect(j.line("2150")!.debit).toBe("1000.0000");
    expect(j.line("1300")!.debit).toBe("200.0000");
    expect(j.line("2100")!.credit).toBe("1200.0000");
    expect(j.totalDebit).toBe(j.totalCredit);
    expect(await itemPrice(s)).toBe("120.0000");
  });

  it("NEVER: tidak memperbarui nilai penerimaan maupun harga beli; selisih ke akun selisih pembelian", async () => {
    const s = await setup();
    const { poId } = await receiveFromPo(s, "10", "120");
    expect(await itemPrice(s)).toBe("120.0000");
    const put = await api(s, "/module-preferences/purchase", { receiveUpdateMode: "NEVER" }, "PUT");
    expect(put.status, JSON.stringify(put.body)).toBe(200);

    const pi = await invoiceFromPo(s, poId, "10", "100");
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);

    const j = await journalOf(s, pi.body.journalId);
    expect(j.line("2150")!.debit).toBe("1200.0000");
    expect(j.line("5100")!.credit).toBe("200.0000");
    expect(j.line("1300")).toBeUndefined();
    expect(j.line("2100")!.credit).toBe("1000.0000");
    expect(j.totalDebit).toBe(j.totalCredit);
    expect(await itemPrice(s)).toBe("120.0000");
  });

  it("SAME_PERIOD: tidak memperbarui bila tanggal faktur dan penerimaan beda periode", async () => {
    const s = await setup();
    const { poId } = await receiveFromPo(s, "10", "120", "2026-01-11");
    const put = await api(s, "/module-preferences/purchase", { receiveUpdateMode: "SAME_PERIOD" }, "PUT");
    expect(put.status, JSON.stringify(put.body)).toBe(200);

    const pi = await invoiceFromPo(s, poId, "10", "100", "2026-02-01");
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);
    const j = await journalOf(s, pi.body.journalId);
    expect(j.line("5100")!.credit).toBe("200.0000");
    expect(j.line("1300")).toBeUndefined();
    expect(await itemPrice(s)).toBe("120.0000");
  });

  it("SAME_PERIOD: memperbarui bila tanggal faktur dan penerimaan satu periode", async () => {
    const s = await setup();
    const { poId } = await receiveFromPo(s, "10", "120", "2026-01-11");
    const put = await api(s, "/module-preferences/purchase", { receiveUpdateMode: "SAME_PERIOD" }, "PUT");
    expect(put.status, JSON.stringify(put.body)).toBe(200);

    const pi = await invoiceFromPo(s, poId, "10", "100", "2026-01-20");
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);
    const j = await journalOf(s, pi.body.journalId);
    expect(j.line("1300")!.credit).toBe("200.0000");
    expect(j.line("5100")).toBeUndefined();
    expect(await itemPrice(s)).toBe("100.0000");
  });

  it("menolak faktur dengan kuantitas melebihi barang yang diterima", async () => {
    const s = await setup();
    const { poId } = await receiveFromPo(s, "5", "100");
    const pi = await invoiceFromPo(s, poId, "10", "100");
    expect(pi.status).toBe(400);
    expect(pi.body.message).toBe("Invoice quantity exceeds received quantity");
  });
});
