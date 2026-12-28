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
  taxes: { id: string; code: string; kind: string; rate: string }[];
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f118-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: "F118 Pajak Barang" },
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
  const t = await api("/taxes");
  expect(t.status, JSON.stringify(t.body)).toBe(200);
  return { token, companyId, api, taxes: t.body.data };
}

async function journalCodes(journalId: string): Promise<Record<string, { debit: string; credit: string }>> {
  const db = await getDb();
  const r = await db.query<{ code: string; debit: string; credit: string }>(
    `SELECT a.code, jl.debit, jl.credit
       FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
      WHERE jl.journal_id = $1`,
    [journalId],
  );
  return Object.fromEntries(r.rows.map((x) => [x.code, { debit: x.debit, credit: x.credit }]));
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

describe("F118: referensi kode pajak & pajak penjualan/pembelian per barang", () => {
  it("menyimpan ref kode pajak dan pajak default barang serta memvalidasi jenis pajak", async () => {
    const s = await setup();
    const ppnOut = s.taxes.find((t) => t.code === "PPN-OUT")!;
    const ppnIn = s.taxes.find((t) => t.code === "PPN-IN")!;
    const pph23 = s.taxes.find((t) => t.code === "PPH23")!;

    const created = await s.api("/items", {
      code: "BRG-118",
      name: "Pompa Hidrolik",
      unit: "PCS",
      sellingPrice: "1000000",
      taxCodeRef: " 01.00.00 ",
      salesTaxId: ppnOut.id,
      purchaseTaxId: ppnIn.id,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.taxCodeRef).toBe("01.00.00");
    expect(created.body.salesTaxId).toBe(ppnOut.id);
    expect(created.body.salesTaxCode).toBe("PPN-OUT");
    expect(created.body.salesTaxRate).toBe("11.0000");
    expect(created.body.purchaseTaxId).toBe(ppnIn.id);
    expect(created.body.purchaseTaxCode).toBe("PPN-IN");
    expect(created.body.purchaseTaxRate).toBe("11.0000");

    const detail = await s.api(`/items/${created.body.id}`);
    expect(detail.status, JSON.stringify(detail.body)).toBe(200);
    expect(detail.body.taxCodeRef).toBe("01.00.00");
    expect(detail.body.salesTaxCode).toBe("PPN-OUT");
    expect(detail.body.purchaseTaxCode).toBe("PPN-IN");

    const list = await s.api("/items");
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    const row = (list.body.data as any[]).find((x) => x.id === created.body.id);
    expect(row.taxCodeRef).toBe("01.00.00");
    expect(row.salesTaxId).toBe(ppnOut.id);
    expect(row.purchaseTaxId).toBe(ppnIn.id);

    // update sebagian: hanya purchaseTaxId → salesTaxId tetap
    const upd = await s.api(`/items/${created.body.id}`, { purchaseTaxId: pph23.id, taxCodeRef: "02.00.00" }, "PATCH");
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body.taxCodeRef).toBe("02.00.00");
    expect(upd.body.salesTaxId).toBe(ppnOut.id);
    expect(upd.body.purchaseTaxId).toBe(pph23.id);
    expect(upd.body.purchaseTaxRate).toBe("2.0000");

    // jenis pajak salah: pajak masukan untuk penjualan
    const wrongSales = await s.api("/items", { code: "BRG-119", name: "Salah Jenis", salesTaxId: ppnIn.id });
    expect(wrongSales.status, JSON.stringify(wrongSales.body)).toBe(400);
    expect(wrongSales.body.message).toBe("Sales tax must be PPN_OUT");

    // jenis pajak salah: pajak keluaran untuk pembelian
    const wrongPurchase = await s.api("/items", { code: "BRG-120", name: "Salah Jenis 2", purchaseTaxId: ppnOut.id });
    expect(wrongPurchase.status, JSON.stringify(wrongPurchase.body)).toBe(400);
    expect(wrongPurchase.body.message).toBe("Purchase tax must be PPN_IN or PPH23");

    // pajak tidak ada di master perusahaan
    const missing = await s.api("/items", { code: "BRG-121", name: "Tidak Ada", salesTaxId: randomUUID() });
    expect(missing.status, JSON.stringify(missing.body)).toBe(404);
    expect(missing.body.message).toBe("Tax not found");

    // ref kode pajak > 30 karakter
    const tooLong = await s.api("/items", { code: "BRG-122", name: "Panjang", taxCodeRef: "X".repeat(31) });
    expect(tooLong.status, JSON.stringify(tooLong.body)).toBe(400);
    expect(tooLong.body.message).toBe("Field too long (max 30)");

    // kosongkan kembali dengan PATCH null
    const cleared = await s.api(`/items/${created.body.id}`, { salesTaxId: null, purchaseTaxId: null }, "PATCH");
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    expect(cleared.body.salesTaxId).toBeNull();
    expect(cleared.body.purchaseTaxId).toBeNull();
  });

  it("faktur penjualan menghitung PPN otomatis dari pajak default barang", async () => {
    const s = await setup();
    const ppnOut = s.taxes.find((t) => t.code === "PPN-OUT")!;
    const item = await s.api("/items", {
      code: "BRG-S1",
      name: "Barang Kena Pajak",
      sellingPrice: "1000000",
      salesTaxId: ppnOut.id,
    });
    expect(item.status, JSON.stringify(item.body)).toBe(201);

    const inv = await s.api("/sales-invoices", {
      date: "2026-12-05",
      customerName: "PT Maju F118",
      lines: [{ itemId: item.body.id, qty: "1", unitPrice: "1000000" }],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    expect(inv.body.taxAmount).toBe("110000.0000");
    expect(inv.body.total).toBe("1000000.0000");
    expect(inv.body.totalReceivable).toBe("1110000.0000");

    const detail = await s.api(`/sales-invoices/${inv.body.id}`);
    const lines = await journalCodes(detail.body.journal_id);
    expect(lines["2110"].credit).toBe("110000.0000");

    // taxAmount eksplisit menang atas pajak default barang
    const manual = await s.api("/sales-invoices", {
      date: "2026-12-05",
      customerName: "PT Maju F118",
      taxAmount: "5000",
      lines: [{ itemId: item.body.id, qty: "1", unitPrice: "1000000" }],
    });
    expect(manual.status, JSON.stringify(manual.body)).toBe(201);
    expect(manual.body.taxAmount).toBe("5000.0000");

    // campuran barang berpajak dan tanpa pajak → minta taxId eksplisit
    const plain = await s.api("/items", { code: "BRG-S2", name: "Tanpa Pajak" });
    expect(plain.status, JSON.stringify(plain.body)).toBe(201);
    const mixed = await s.api("/sales-invoices", {
      date: "2026-12-05",
      customerName: "PT Maju F118",
      lines: [
        { itemId: item.body.id, qty: "1", unitPrice: "1000000" },
        { itemId: plain.body.id, qty: "1", unitPrice: "1000000" },
      ],
    });
    expect(mixed.status, JSON.stringify(mixed.body)).toBe(400);
    expect(mixed.body.message).toBe("Items have different sales tax; specify taxId");

    // taxId eksplisit tanpa taxAmount → hitung dari tarif master pajak
    const explicit = await s.api("/sales-invoices", {
      date: "2026-12-05",
      customerName: "PT Maju F118",
      taxId: ppnOut.id,
      lines: [
        { itemId: item.body.id, qty: "1", unitPrice: "1000000" },
        { itemId: plain.body.id, qty: "1", unitPrice: "1000000" },
      ],
    });
    expect(explicit.status, JSON.stringify(explicit.body)).toBe(201);
    expect(explicit.body.taxAmount).toBe("220000.0000");
  });

  it("faktur pembelian menghitung PPN Masukan otomatis dari pajak default barang", async () => {
    const s = await setup();
    const ppnIn = s.taxes.find((t) => t.code === "PPN-IN")!;
    const pph23 = s.taxes.find((t) => t.code === "PPH23")!;
    const item = await s.api("/items", {
      code: "BRG-P1",
      name: "Barang Masuk Kena Pajak",
      purchaseTaxId: ppnIn.id,
    });
    expect(item.status, JSON.stringify(item.body)).toBe(201);

    const pi = await s.api("/purchase-invoices", {
      date: "2026-12-05",
      supplierName: "PT Sumber F118",
      lines: [{ itemId: item.body.id, qty: "2", unitPrice: "500000" }],
    });
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);
    expect(pi.body.taxAmount).toBe("110000.0000");
    expect(pi.body.total).toBe("1000000.0000");
    expect(pi.body.totalPayable).toBe("1110000.0000");

    const detail = await s.api(`/purchase-invoices/${pi.body.id}`);
    const lines = await journalCodes(detail.body.journal_id);
    expect(lines["1150"].debit).toBe("110000.0000");

    // PPh 23 (tarif 2%) sebagai pajak default pembelian → memakai akun pajak 2200
    const itemPph = await s.api("/items", { code: "BRG-P2", name: "Jasa Kena PPh23", purchaseTaxId: pph23.id });
    expect(itemPph.status, JSON.stringify(itemPph.body)).toBe(201);
    const piPph = await s.api("/purchase-invoices", {
      date: "2026-12-05",
      supplierName: "PT Sumber F118",
      lines: [{ itemId: itemPph.body.id, qty: "1", unitPrice: "1000000" }],
    });
    expect(piPph.status, JSON.stringify(piPph.body)).toBe(201);
    expect(piPph.body.taxAmount).toBe("20000.0000");
    const detPph = await s.api(`/purchase-invoices/${piPph.body.id}`);
    const linesPph = await journalCodes(detPph.body.journal_id);
    expect(linesPph["2200"].debit).toBe("20000.0000");
  });
});
