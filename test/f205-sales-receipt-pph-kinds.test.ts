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
  bank: string;
  api: (path: string, body?: unknown, method?: string) => Promise<{ status: number; body: any }>;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f205${randomUUID()}@example.com`, password: "secret123", companyName: "F205 Sales PPh" },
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
  const banks = await api("/bank-accounts");
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!.id;
  return { token, companyId, bank, api };
}

async function balanceOf(s: Ctx, code: string): Promise<number> {
  const tb = await s.api("/reports/trial-balance");
  const rows = (tb.body.lines ?? []) as any[];
  const row = rows.find((r) => r.code === code);
  return row ? Number(row.balance) : 0;
}

async function makeSalesInvoice(s: Ctx, amount = "10000000") {
  const r = await s.api("/sales-invoices", {
    date: "2026-03-01",
    customerName: "PT Pelanggan F205",
    lines: [{ description: "Jasa F205", qty: 1, unitPrice: amount }],
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string };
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

describe("F205: pemotongan PPh 4(2)/22/15/24/26 oleh pelanggan pada penerimaan penjualan", () => {
  it("PPH_4_2: tarif 10%, bukti potong BP42 RECEIVED + jurnal prepaid PPh", async () => {
    const s = await setup();
    const inv = await makeSalesInvoice(s, "10000000");
    const rec = await s.api("/sales-receipts", {
      invoiceId: inv.id, bankAccountId: s.bank, date: "2026-03-09", amount: "9000000",
      withholdingKind: "PPH_4_2", withholdingBase: "10000000", withholdingRate: "10",
      withholdingNumber: "BP42-S-1", taxObject: "Sewa",
    });
    expect(rec.status, JSON.stringify(rec.body)).toBe(201);
    expect(rec.body.withholdingKind).toBe("PPH_4_2");
    expect(rec.body.withholdingAmount).toBe("1000000.0000");
    expect(rec.body.pphFinalWithholdingId).toBeTruthy();
    expect(rec.body.pph23WithholdingId).toBeNull();
    expect(rec.body.invoiceStatus).toBe("PAID");
    expect(await balanceOf(s, "1160")).toBe(1000000);

    const wh = await s.api("/pph-final-withholdings?type=RECEIVED&month=2026-03&kind=PPH_4_2");
    expect(wh.status, JSON.stringify(wh.body)).toBe(200);
    const row = (wh.body.data as any[]).find((r) => r.id === rec.body.pphFinalWithholdingId);
    expect(row).toBeTruthy();
    expect(row.taxKind).toBe("PPH_4_2");
    expect(row.amount).toBe("1000000.0000");
    expect(row.rate).toBe("10.0000");
    expect(String(row.number)).toContain("BP42");
    expect(row.certificateNumber).toBe("BP42-S-1");
  });

  it("PPH_22: dipungut bendahara, tarif override 1.5%, tidak membuat bukti potong PPh 23", async () => {
    const s = await setup();
    const inv = await makeSalesInvoice(s, "10000000");
    const rec = await s.api("/sales-receipts", {
      invoiceId: inv.id, bankAccountId: s.bank, date: "2026-03-10", amount: "9850000",
      withholdingKind: "PPH_22", withholdingBase: "10000000", withholdingRate: "1.5",
      withholdingNumber: "BP22-S-1", taxObject: "Barang",
    });
    expect(rec.status, JSON.stringify(rec.body)).toBe(201);
    expect(rec.body.withholdingAmount).toBe("150000.0000");
    expect(rec.body.pphFinalWithholdingId).toBeTruthy();
    expect(rec.body.pph23WithholdingId).toBeNull();
    expect(await balanceOf(s, "1160")).toBe(150000);
  });

  it("PPH_26: withholdingAmount eksplisit memakai tarif master 20% default", async () => {
    const s = await setup();
    const inv = await makeSalesInvoice(s, "10000000");
    const rec = await s.api("/sales-receipts", {
      invoiceId: inv.id, bankAccountId: s.bank, date: "2026-03-11", amount: "9000000",
      withholdingKind: "PPH_26", withholdingAmount: "1000000",
      withholdingNumber: "BP26-S-1", taxObject: "Jasa",
    });
    expect(rec.status, JSON.stringify(rec.body)).toBe(201);
    expect(rec.body.withholdingAmount).toBe("1000000.0000");
    const row = await s.api(`/pph-final-withholdings/${rec.body.pphFinalWithholdingId}`);
    expect(row.status, JSON.stringify(row.body)).toBe(200);
    expect(row.body.taxKind).toBe("PPH_26");
    expect(row.body.rate).toBe("20.0000");
    expect(String(row.body.number)).toContain("BP26");
  });

  it("void penerimaan: bukti potong PPh final ikut VOID + jurnal dibalik", async () => {
    const s = await setup();
    const inv = await makeSalesInvoice(s, "10000000");
    const rec = await s.api("/sales-receipts", {
      invoiceId: inv.id, bankAccountId: s.bank, date: "2026-03-12", amount: "9900000",
      withholdingKind: "PPH_15", withholdingBase: "10000000", withholdingRate: "1",
      withholdingNumber: "BP15-S-1", taxObject: "Pelayaran",
    });
    expect(rec.status, JSON.stringify(rec.body)).toBe(201);
    const v = await s.api(`/sales-receipts/${rec.body.id}/void`, {});
    expect(v.status, JSON.stringify(v.body)).toBe(201);
    const row = await s.api(`/pph-final-withholdings/${rec.body.pphFinalWithholdingId}`);
    expect(row.body.status).toBe("VOID");
    expect(await balanceOf(s, "1160")).toBe(0);
  });

  it("validasi: jenis PPh tidak dikenal -> 400, jenis PPh 23 tetap menghasilkan pph23_withholdings", async () => {
    const s = await setup();
    const inv = await makeSalesInvoice(s, "10000000");
    const bad = await s.api("/sales-receipts", {
      invoiceId: inv.id, bankAccountId: s.bank, date: "2026-03-13", amount: "10000000",
      withholdingKind: "PPH_99", withholdingBase: "10000000", withholdingNumber: "BP-X",
    });
    expect(bad.status).toBe(400);

    const rec = await s.api("/sales-receipts", {
      invoiceId: inv.id, bankAccountId: s.bank, date: "2026-03-13", amount: "10000000",
      withholdingKind: "PPH23", withholdingBase: "10000000",
      withholdingNumber: "BP23-S-1", taxObject: "Jasa",
    });
    expect(rec.status, JSON.stringify(rec.body)).toBe(201);
    expect(rec.body.pph23WithholdingId).toBeTruthy();
    expect(rec.body.pphFinalWithholdingId).toBeNull();
  });
});
