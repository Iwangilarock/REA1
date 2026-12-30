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
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body };
}

interface Ctx {
  api: (path: string, body?: unknown, method?: string) => Promise<{ status: number; body: any }>;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f229${randomUUID()}@example.com`, password: "secret123", companyName: "F229 PPh23 Pembelian" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, { token, companyId, body, method: method ?? (body !== undefined ? "POST" : "GET") });
  return { api };
}

beforeAll(async () => {
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0, "127.0.0.1");
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  if (app) await app.close();
});

describe("F229: PPh 23 item-level pada faktur pembelian", () => {
  it("menghitung PPh 23 per baris, mengurangi utang usaha, dan rekap arah PURCHASE", async () => {
    const s = await setup();
    const inv = await s.api("/purchase-invoices", {
      date: "2026-03-10",
      supplierName: "CV Pemasok F229",
      lines: [
        { description: "Jasa Konsultan", qty: 1, unitPrice: "10000000", pph23ObjectCode: "24-104-03" },
        { description: "Sewa Alat", qty: 1, unitPrice: "1000000", pph23ObjectCode: "24-102-01", pph23Rate: "15" },
        { description: "Barang non-jasa", qty: 2, unitPrice: "500000" },
      ],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    // Jasa 10jt x 2% = 200rb; sewa 1jt x 15% = 150rb; total 350rb
    expect(inv.body.withholdingAmount).toBe("350000.0000");
    expect(inv.body.withholdingNumber).toBe(`BP23-${inv.body.number}`);
    expect(inv.body.totalPayable).toBe("11650000.0000");

    const detail = await s.api(`/purchase-invoices/${inv.body.id}`);
    expect(detail.status).toBe(200);
    const lines = detail.body.lines as any[];
    const jasa = lines.find((l) => l.description === "Jasa Konsultan");
    const sewa = lines.find((l) => l.description === "Sewa Alat");
    const barang = lines.find((l) => l.description === "Barang non-jasa");
    expect(jasa.pph23_object_code).toBe("24-104-03");
    expect(jasa.pph23_amount).toBe("200000.0000");
    expect(jasa.pph23_base).toBe("10000000.0000");
    expect(sewa.pph23_rate).toBe("15.0000");
    expect(sewa.pph23_amount).toBe("150000.0000");
    expect(barang.pph23_amount).toBe("0.0000");
    expect(barang.pph23_object_code).toBe("");
    expect(detail.body.remaining).toBe("11650000.0000");

    // PPh 23 dipotong → kredit Utang PPh 23 (2200), Utang usaha bersih
    const j = await s.api(`/journals/${inv.body.journalId}`);
    expect(j.status).toBe(200);
    const jl = j.body.lines as { code: string; debit: string; credit: string }[];
    expect(jl.find((l) => l.code === "2200")!.credit).toBe("350000.0000");
    const credits = jl.reduce((a, l) => a + Math.round(Number(l.credit) * 10000), 0);
    const debits = jl.reduce((a, l) => a + Math.round(Number(l.debit) * 10000), 0);
    expect(credits).toBe(debits);

    const rep = await s.api("/reports/pph23-item-lines?month=2026-03&direction=PURCHASE");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.direction).toBe("PURCHASE");
    expect(rep.body.count).toBe(2);
    expect(rep.body.totals.amount).toBe("350000.0000");
    expect(rep.body.totals.baseAmount).toBe("11000000.0000");
    expect(rep.body.rows[0].counterpartName).toBe("CV Pemasok F229");
    const byCode = rep.body.byCode as any[];
    expect(byCode.find((c) => c.objectCode === "24-104-03").amount).toBe("200000.0000");
    expect(byCode.find((c) => c.objectCode === "24-102-01").amount).toBe("150000.0000");

    const csv = await s.api("/reports/pph23-item-lines.csv?month=2026-03&direction=PURCHASE");
    expect(csv.status).toBe(200);
    expect(String(csv.body)).toContain("Pemasok");
    expect(String(csv.body)).toContain("Jasa Konsultan");

    // arah default SALES tidak memuat faktur pembelian
    const salesRep = await s.api("/reports/pph23-item-lines?month=2026-03");
    expect(salesRep.status).toBe(200);
    expect(salesRep.body.direction).toBe("SALES");
    expect(salesRep.body.count).toBe(0);
    const badDir = await s.api("/reports/pph23-item-lines?month=2026-03&direction=BOTH");
    expect(badDir.status).toBe(400);
  });

  it("menolak kode objek invalid dan tarif tanpa kode objek", async () => {
    const s = await setup();
    const badCode = await s.api("/purchase-invoices", {
      date: "2026-03-11",
      supplierName: "CV Invalid",
      lines: [{ description: "Jasa", qty: 1, unitPrice: "1000000", pph23ObjectCode: "XX-1" }],
    });
    expect(badCode.status).toBe(400);
    const badRate = await s.api("/purchase-invoices", {
      date: "2026-03-11",
      supplierName: "CV Invalid",
      lines: [{ description: "Jasa", qty: 1, unitPrice: "1000000", pph23Rate: "2" }],
    });
    expect(badRate.status).toBe(400);
  });

  it("pembayaran dibatasi oleh sisa utang setelah PPh 23", async () => {
    const s = await setup();
    const banks = await s.api("/bank-accounts");
    expect(banks.status).toBe(200);
    const bankId = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!.id;
    const inv = await s.api("/purchase-invoices", {
      date: "2026-03-12",
      supplierName: "CV Bayar F229",
      lines: [{ description: "Jasa", qty: 1, unitPrice: "5000000", pph23ObjectCode: "24-104-03" }],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    expect(inv.body.totalPayable).toBe("4900000.0000");
    const over = await s.api("/purchase-payments", {
      invoiceId: inv.body.id, bankAccountId: bankId, date: "2026-03-13", amount: "4900001",
    });
    expect(over.status).toBe(400);
  });
});
