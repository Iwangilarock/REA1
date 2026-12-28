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
  accounts: { id: string; code: string; name: string; type: string }[];
}

let seq = 0;

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

function accId(s: Ctx, code: string): string {
  const a = s.accounts.find((x) => x.code === code);
  if (!a) throw new Error(`account ${code} missing`);
  return a.id;
}

async function setup(): Promise<Ctx> {
  seq += 1;
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f135-${seq}-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: `F135 ${seq}` },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const s: Ctx = {
    token: reg.body.token,
    companyId: reg.body.company.id,
    itemId: "",
    warehouseId: "",
    accounts: [],
  };
  const acc = await api(s, "/accounts");
  expect(acc.status).toBe(200);
  s.accounts = acc.body.data;
  const item = await api(s, "/items", { code: `ITM-F135-${seq}`, name: `Barang F135 ${seq}`, unit: "PCS", sellingPrice: "150" });
  expect(item.status, JSON.stringify(item.body)).toBe(201);
  s.itemId = item.body.id;
  const wh = await api(s, "/warehouses", { name: `Gudang F135 ${seq}` });
  expect(wh.status, JSON.stringify(wh.body)).toBe(201);
  s.warehouseId = wh.body.id;
  return s;
}

async function journalOf(s: Ctx, journalId: string) {
  const j = await api(s, `/journals/${journalId}`);
  expect(j.status, JSON.stringify(j.body)).toBe(200);
  const lines = j.body.lines as { code: string; debit: string; credit: string }[];
  const line = (code: string) => lines.find((l) => l.code === code);
  return { lines, line, totalDebit: j.body.totalDebit as string, totalCredit: j.body.totalCredit as string };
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

describe("F135 preferensi pembelian: akun perantara aset & selisih biaya pemasok lain", () => {
  it("preferensi purchase memuat dua field baru dan CoA punya akun 1255 Pembelian Aset Perantara", async () => {
    const s = await setup();
    const list = await api(s, "/module-preferences");
    expect(list.status).toBe(200);
    const purchase = list.body.data.find((m: any) => m.module === "purchase");
    expect(purchase.values.purchaseAssetInterimAccount).toBe("1255");
    expect(purchase.values.purchaseOtherSupplierDifferenceAccount).toBe("5100");
    expect(purchase.fields.find((f: any) => f.key === "purchaseAssetInterimAccount").label).toBe("Akun Perantara Pembelian Aset");
    expect(purchase.fields.find((f: any) => f.key === "purchaseOtherSupplierDifferenceAccount").label).toBe("Akun Selisih Biaya Pemasok Lain");

    const a1255 = s.accounts.find((x) => x.code === "1255");
    expect(a1255).toBeTruthy();
    expect(a1255!.name).toBe("Pembelian Aset Perantara");
    expect(a1255!.type).toBe("ASSET");
  });

  it("faktur pembelian dengan baris aset: debit ke 1255 (bukan akun aset 1500), baris tersimpan is_asset", async () => {
    const s = await setup();
    const pi = await api(s, "/purchase-invoices", {
      date: "2026-02-10",
      supplierName: "Supplier F135",
      taxAmount: "0",
      lines: [
        { description: "Genset 100 kVA", qty: "1", unitPrice: "10000", accountId: accId(s, "1500"), isAsset: true },
        { description: "Ongkos kirim", qty: "1", unitPrice: "500", accountId: accId(s, "6200") },
      ],
    });
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);
    expect(pi.body.kind).toBe("EXPENSE");
    const j = await journalOf(s, pi.body.journalId);
    expect(j.line("1255")!.debit).toBe("10000.0000");
    expect(j.line("1500")).toBeUndefined();
    expect(j.line("6200")!.debit).toBe("500.0000");
    expect(j.line("2100")!.credit).toBe("10500.0000");
    expect(j.totalDebit).toBe(j.totalCredit);

    const detail = await api(s, `/purchase-invoices/${pi.body.id}`);
    expect(detail.status).toBe(200);
    const assetLine = detail.body.lines.find((l: any) => l.is_asset === true);
    expect(assetLine).toBeTruthy();
    expect(assetLine.account_code).toBe("1500");
    expect(assetLine.amount).toBe("10000.0000");
  });

  it("preferensi akun perantara bisa diubah; semua baris aset tetap dibukukan ke akun perantara", async () => {
    const s = await setup();
    const put = await api(s, "/module-preferences/purchase", { purchaseAssetInterimAccount: "1190" }, "PUT");
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    expect(put.body.values.purchaseAssetInterimAccount).toBe("1190");
    const pi = await api(s, "/purchase-invoices", {
      date: "2026-02-11",
      supplierName: "Supplier F135",
      taxAmount: "0",
      lines: [{ description: "Mesin bubut", qty: "1", unitPrice: "7500", accountId: accId(s, "1500"), isAsset: true }],
    });
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);
    expect(pi.body.kind).toBe("EXPENSE");
    const j = await journalOf(s, pi.body.journalId);
    expect(j.line("1190")!.debit).toBe("7500.0000");
    expect(j.line("1255")).toBeUndefined();
  });

  it("menolak baris aset tanpa accountId, baris aset dengan akun EXPENSE, dan baris biasa dengan akun ASSET", async () => {
    const s = await setup();
    const noAcc = await api(s, "/purchase-invoices", {
      date: "2026-02-12",
      supplierName: "Supplier F135",
      lines: [{ description: "Tanpa akun", qty: "1", unitPrice: "100", isAsset: true }],
    });
    expect(noAcc.status).toBe(400);
    expect(noAcc.body.message).toContain("asset line requires accountId");

    const badType = await api(s, "/purchase-invoices", {
      date: "2026-02-12",
      supplierName: "Supplier F135",
      lines: [{ description: "Aset ke beban", qty: "1", unitPrice: "100", accountId: accId(s, "5100"), isAsset: true }],
    });
    expect(badType.status).toBe(400);
    expect(badType.body.message).toContain("Asset line accountId must be an ASSET account");

    const nonAsset = await api(s, "/purchase-invoices", {
      date: "2026-02-12",
      supplierName: "Supplier F135",
      lines: [{ description: "Bukan aset", qty: "1", unitPrice: "100", accountId: accId(s, "1500") }],
    });
    expect(nonAsset.status).toBe(400);
    expect(nonAsset.body.message).toContain("accountId must be an EXPENSE account");
  });

  it("PO dan faktur dari pemasok berbeda: selisih harga masuk akun selisih biaya pemasok lain", async () => {
    const s = await setup();
    const put = await api(s, "/module-preferences/purchase", { purchaseOtherSupplierDifferenceAccount: "5990" }, "PUT");
    expect(put.status, JSON.stringify(put.body)).toBe(200);

    const po = await api(s, "/purchase-orders", {
      date: "2026-01-10",
      supplierName: "Supplier F135 A",
      lines: [{ description: "Barang F135", qty: "10", unitPrice: "120", itemId: s.itemId }],
    });
    expect(po.status, JSON.stringify(po.body)).toBe(201);
    const conf = await api(s, `/purchase-orders/${po.body.id}/confirm`, {}, "POST");
    expect(conf.status, JSON.stringify(conf.body)).toBe(201);
    const detail = await api(s, `/purchase-orders/${po.body.id}`);
    const gr = await api(s, "/goods-receipts", {
      poId: po.body.id,
      date: "2026-01-11",
      warehouseId: s.warehouseId,
      lines: [{ poLineId: detail.body.lines[0].id, qty: "10" }],
    });
    expect(gr.status, JSON.stringify(gr.body)).toBe(201);

    // pemasok sama: selisih (lebih mahal 200) tetap ke persediaan 1300 karena ALWAYS
    const same = await api(s, "/purchase-invoices", {
      date: "2026-02-10",
      supplierName: "Supplier F135 A",
      poId: po.body.id,
      taxAmount: "0",
      lines: [{ description: "Barang F135", qty: "10", unitPrice: "140", itemId: s.itemId }],
    });
    expect(same.status, JSON.stringify(same.body)).toBe(201);
    const jSame = await journalOf(s, same.body.journalId);
    expect(jSame.line("1300")!.debit).toBe("200.0000");
    expect(jSame.line("5990")).toBeUndefined();

    // pemasok berbeda: selisih 200 ke 5990
    const diff = await api(s, "/purchase-invoices", {
      date: "2026-02-11",
      supplierName: "Supplier F135 B",
      poId: po.body.id,
      taxAmount: "0",
      lines: [{ description: "Barang F135", qty: "10", unitPrice: "160", itemId: s.itemId }],
    });
    expect(diff.status, JSON.stringify(diff.body)).toBe(201);
    expect(diff.body.priceDifference).toBe("400.0000");
    const jDiff = await journalOf(s, diff.body.journalId);
    expect(jDiff.line("5990")!.debit).toBe("400.0000");
    expect(jDiff.line("1300")).toBeUndefined();
    expect(jDiff.totalDebit).toBe(jDiff.totalCredit);
  });
});
