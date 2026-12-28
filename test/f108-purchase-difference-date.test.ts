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
    body: { email: `f108-${seq}-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: `F108 ${seq}` },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const s: Ctx = { token: reg.body.token, companyId: reg.body.company.id, itemId: "", warehouseId: "" };
  const item = await api(s, "/items", { code: `ITM-F108-${seq}`, name: `Barang F108 ${seq}`, unit: "PCS", sellingPrice: "150" });
  expect(item.status, JSON.stringify(item.body)).toBe(201);
  s.itemId = item.body.id;
  const wh = await api(s, "/warehouses", { name: `Gudang F108 ${seq}` });
  expect(wh.status, JSON.stringify(wh.body)).toBe(201);
  s.warehouseId = wh.body.id;
  return s;
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

async function poWithReceipts(s: Ctx, receipts: { qty: string; date: string }[], price: string) {
  const totalQty = receipts.reduce((acc, r) => acc + Number(r.qty), 0).toString();
  const po = await api(s, "/purchase-orders", {
    date: "2026-01-10",
    supplierName: "Supplier F108",
    lines: [{ description: "Barang F108", qty: totalQty, unitPrice: price, itemId: s.itemId }],
  });
  expect(po.status, JSON.stringify(po.body)).toBe(201);
  const conf = await api(s, `/purchase-orders/${po.body.id}/confirm`, {}, "POST");
  expect(conf.status, JSON.stringify(conf.body)).toBe(201);
  const detail = await api(s, `/purchase-orders/${po.body.id}`);
  const poLineId = detail.body.lines[0].id;
  for (const r of receipts) {
    const gr = await api(s, "/goods-receipts", {
      poId: po.body.id,
      date: r.date,
      warehouseId: s.warehouseId,
      lines: [{ poLineId, qty: r.qty }],
    });
    expect(gr.status, JSON.stringify(gr.body)).toBe(201);
  }
  return po.body.id as string;
}

async function invoiceFromPo(s: Ctx, poId: string, qty: string, price: string, date = "2026-02-10") {
  return api(s, "/purchase-invoices", {
    date,
    supplierName: "Supplier F108",
    poId,
    taxAmount: "0",
    memo: "Tagihan F108",
    lines: [{ description: "Barang F108", qty, unitPrice: price, itemId: s.itemId }],
  });
}

async function journalOf(s: Ctx, journalId: string) {
  const j = await api(s, `/journals/${journalId}`);
  expect(j.status, JSON.stringify(j.body)).toBe(200);
  const lines = j.body.lines as { code: string; debit: string; credit: string }[];
  const line = (code: string) => lines.find((l) => l.code === code);
  return { date: String(j.body.date).slice(0, 10), lines, line, totalDebit: j.body.totalDebit as string, totalCredit: j.body.totalCredit as string };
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

describe("F108 tanggal jurnal selisih biaya pembelian", () => {
  it("preferensi pembelian memuat purchaseDifferenceDateMode INVOICE, menolak nilai asing, dan bisa diubah ke RECEIPT", async () => {
    const s = await setup();
    const list = await api(s, "/module-preferences");
    expect(list.status).toBe(200);
    const purchase = list.body.data.find((m: any) => m.module === "purchase");
    expect(purchase.values.purchaseDifferenceDateMode).toBe("INVOICE");
    const field = purchase.fields.find((f: any) => f.key === "purchaseDifferenceDateMode");
    expect(field.label).toBe("Tanggal Jurnal Selisih Biaya Pembelian");
    expect(field.options).toEqual(["INVOICE", "RECEIPT"]);

    const bad = await api(s, "/module-preferences/purchase", { purchaseDifferenceDateMode: "OTHER" }, "PUT");
    expect(bad.status).toBe(400);
    const ok = await api(s, "/module-preferences/purchase", { purchaseDifferenceDateMode: "RECEIPT" }, "PUT");
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.values.purchaseDifferenceDateMode).toBe("RECEIPT");
  });

  it("INVOICE (default): selisih tetap satu jurnal pada tanggal faktur", async () => {
    const s = await setup();
    const poId = await poWithReceipts(s, [{ qty: "10", date: "2026-01-11" }], "120");
    const put = await api(s, "/module-preferences/purchase", { receiveUpdateMode: "NEVER" }, "PUT");
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const pi = await invoiceFromPo(s, poId, "10", "100", "2026-02-10");
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);
    expect(pi.body.differenceJournalId).toBeNull();
    const j = await journalOf(s, pi.body.journalId);
    expect(j.date).toBe("2026-02-10");
    expect(j.line("2150")!.debit).toBe("1200.0000");
    expect(j.line("5100")!.credit).toBe("200.0000");
    expect(j.line("2100")!.credit).toBe("1000.0000");
    expect(j.totalDebit).toBe(j.totalCredit);
  });

  it("RECEIPT + NEVER: selisih negatif dipisah ke jurnal bertanggal penerimaan barang paling awal", async () => {
    const s = await setup();
    const poId = await poWithReceipts(
      s,
      [
        { qty: "4", date: "2026-01-11" },
        { qty: "6", date: "2026-01-20" },
      ],
      "120",
    );
    let put = await api(s, "/module-preferences/purchase", { receiveUpdateMode: "NEVER" }, "PUT");
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    put = await api(s, "/module-preferences/purchase", { purchaseDifferenceDateMode: "RECEIPT" }, "PUT");
    expect(put.status, JSON.stringify(put.body)).toBe(200);

    const pi = await invoiceFromPo(s, poId, "10", "100", "2026-02-10");
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);
    expect(pi.body.priceDifference).toBe("-200.0000");
    expect(pi.body.differenceJournalId).toBeTruthy();

    const main = await journalOf(s, pi.body.journalId);
    expect(main.date).toBe("2026-02-10");
    expect(main.line("2150")!.debit).toBe("1000.0000");
    expect(main.line("5100")).toBeUndefined();
    expect(main.line("2100")!.credit).toBe("1000.0000");
    expect(main.totalDebit).toBe(main.totalCredit);

    const diff = await journalOf(s, pi.body.differenceJournalId);
    expect(diff.date).toBe("2026-01-11");
    expect(diff.line("2150")!.debit).toBe("200.0000");
    expect(diff.line("5100")!.credit).toBe("200.0000");
    expect(diff.totalDebit).toBe(diff.totalCredit);
    expect(await itemPrice(s)).toBe("120.0000");
  });

  it("RECEIPT + ALWAYS: selisih positif dipisah ke akun persediaan bertanggal penerimaan dan harga item ikut berubah", async () => {
    const s = await setup();
    const poId = await poWithReceipts(s, [{ qty: "10", date: "2026-01-11" }], "100");
    const put = await api(s, "/module-preferences/purchase", { purchaseDifferenceDateMode: "RECEIPT" }, "PUT");
    expect(put.status, JSON.stringify(put.body)).toBe(200);

    const pi = await invoiceFromPo(s, poId, "10", "120", "2026-02-10");
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);
    expect(pi.body.priceDifference).toBe("200.0000");

    const main = await journalOf(s, pi.body.journalId);
    expect(main.date).toBe("2026-02-10");
    expect(main.line("2150")!.debit).toBe("1000.0000");
    expect(main.line("1300")).toBeUndefined();
    expect(main.line("2100")!.credit).toBe("1000.0000");
    expect(main.totalDebit).toBe(main.totalCredit);

    const diff = await journalOf(s, pi.body.differenceJournalId);
    expect(diff.date).toBe("2026-01-11");
    expect(diff.line("1300")!.debit).toBe("200.0000");
    expect(diff.line("2100")!.credit).toBe("200.0000");
    expect(diff.totalDebit).toBe(diff.totalCredit);
    expect(await itemPrice(s)).toBe("120.0000");
  });

  it("RECEIPT: tanggal penerimaan sama dengan tanggal faktur tidak membuat jurnal terpisah", async () => {
    const s = await setup();
    const poId = await poWithReceipts(s, [{ qty: "10", date: "2026-01-11" }], "100");
    const put = await api(s, "/module-preferences/purchase", { purchaseDifferenceDateMode: "RECEIPT" }, "PUT");
    expect(put.status, JSON.stringify(put.body)).toBe(200);

    const pi = await invoiceFromPo(s, poId, "10", "120", "2026-01-11");
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);
    expect(pi.body.differenceJournalId).toBeNull();
    const j = await journalOf(s, pi.body.journalId);
    expect(j.date).toBe("2026-01-11");
    expect(j.line("1300")!.debit).toBe("200.0000");
    expect(j.line("2100")!.credit).toBe("1200.0000");
    expect(j.totalDebit).toBe(j.totalCredit);
  });

  it("RECEIPT: menolak faktur bila tanggal penerimaan berada di periode yang sudah ditutup, tanpa membuat faktur", async () => {
    const s = await setup();
    const poId = await poWithReceipts(s, [{ qty: "10", date: "2026-01-11" }], "100");
    let put = await api(s, "/module-preferences/purchase", { purchaseDifferenceDateMode: "RECEIPT" }, "PUT");
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    put = await api(s, "/module-preferences/purchase", { receiveUpdateMode: "NEVER" }, "PUT");
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const close = await api(s, "/period-closings", { period: "2026-01" });
    expect(close.status, JSON.stringify(close.body)).toBe(400);
    const j = await api(s, "/journals", {
      date: "2026-01-05",
      memo: "penjualan Januari",
      lines: [
        { code: "1100", debit: "100000" },
        { code: "4100", credit: "100000" },
      ],
    });
    expect(j.status, JSON.stringify(j.body)).toBe(201);
    const close2 = await api(s, "/period-closings", { period: "2026-01" });
    expect(close2.status, JSON.stringify(close2.body)).toBe(201);

    const pi = await invoiceFromPo(s, poId, "10", "90", "2026-02-10");
    expect(pi.status).toBe(409);
    expect(pi.body.message).toBe("Period is closed");

    const list = await api(s, "/purchase-invoices");
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(0);
  });
});
