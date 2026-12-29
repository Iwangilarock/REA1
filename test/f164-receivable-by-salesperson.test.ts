// F164: Laporan Faktur Belum Lunas, Umur Piutang, Rincian Umur Piutang per Penjual + CSV
import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";

let app: INestApplication;
let base = "";

async function call(path: string, opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.companyId) headers["X-Company-Id"] = opts.companyId;
  const res = await fetch(base + path, {
    method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* csv */
  }
  return { status: res.status, body, text };
}

let seq = 0;
async function setup() {
  seq += 1;
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f164-${seq}-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: `F164 ${seq}` },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const banks = await call("/api/v1/bank-accounts", { token, companyId });
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!.id;
  const budi = await call("/api/v1/salespersons", { token, companyId, body: { code: "S1", name: "Budi", commissionPercent: "5" } });
  expect(budi.status, JSON.stringify(budi.body)).toBe(201);
  const siti = await call("/api/v1/salespersons", { token, companyId, body: { code: "S2", name: "Siti", commissionPercent: "5" } });
  expect(siti.status, JSON.stringify(siti.body)).toBe(201);
  return { token, companyId, bank, budiId: budi.body.id as string, sitiId: siti.body.id as string };
}

async function invoice(s: any, body: Record<string, unknown>) {
  const r = await call("/api/v1/sales-invoices", { token: s.token, companyId: s.companyId, body });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.id as string;
}

describe("F164 laporan piutang per tenaga penjual", () => {
  it("faktur belum lunas, umur piutang, rincian, filter, error dan CSV", async () => {
    const s = await setup();
    await invoice(s, {
      date: "2026-01-05", dueDate: "2026-01-05", customerName: "PT Maju", salespersonId: s.budiId,
      lines: [{ description: "Pump A", qty: "1", unitPrice: "1000000" }],
    });
    const invB = await invoice(s, {
      date: "2026-01-05", dueDate: "2026-01-05", customerName: "PT Bina", salespersonId: s.budiId,
      lines: [{ description: "Pump B", qty: "1", unitPrice: "500000" }],
    });
    await invoice(s, {
      date: "2026-02-20", dueDate: "2026-02-20", customerName: "PT Siti", salespersonId: s.sitiId,
      lines: [{ description: "Pump C", qty: "1", unitPrice: "400000" }],
    });
    await invoice(s, {
      date: "2026-02-01", dueDate: "2026-02-01", customerName: "PT Tanpa",
      lines: [{ description: "Pump D", qty: "1", unitPrice: "100000" }],
    });
    const invE = await invoice(s, {
      date: "2026-01-05", dueDate: "2026-01-05", customerName: "PT Lunas", salespersonId: s.sitiId,
      lines: [{ description: "Pump E", qty: "1", unitPrice: "700000" }],
    });
    const rec = await call("/api/v1/sales-receipts", {
      token: s.token, companyId: s.companyId,
      body: { invoiceId: invB, bankAccountId: s.bank, date: "2026-01-20", amount: "200000" },
    });
    expect(rec.status, JSON.stringify(rec.body)).toBe(201);
    const recFull = await call("/api/v1/sales-receipts", {
      token: s.token, companyId: s.companyId,
      body: { invoiceId: invE, bankAccountId: s.bank, date: "2026-02-10", amount: "700000" },
    });
    expect(recFull.status, JSON.stringify(recFull.body)).toBe(201);

    const rep = await call("/api/v1/reports/unpaid-invoices-by-salesperson?asOf=2026-03-01", { token: s.token, companyId: s.companyId });
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.asOf).toBe("2026-03-01");
    expect(rep.body.agingBase).toBe("DUE_DATE");
    expect(rep.body.bucketDays).toBe(30);
    expect(rep.body.rows.length).toBe(4);
    expect(rep.body.totals.invoices).toBe(4);
    expect(rep.body.totals.salespersons).toBe(3);
    expect(rep.body.totals.outstanding).toBe("1800000.0000");

    const budi = (rep.body.bySalesperson as any[]).find((x) => x.salesperson === "Budi");
    expect(budi.invoices).toBe(2);
    expect(budi.receivable).toBe("1500000.0000");
    expect(budi.paid).toBe("200000.0000");
    expect(budi.outstanding).toBe("1300000.0000");
    expect(budi.oldestDays).toBe(55);
    expect(budi.aging.d31_60).toBe("1300000.0000");

    const siti = (rep.body.bySalesperson as any[]).find((x) => x.salesperson === "Siti");
    expect(siti.invoices).toBe(1);
    expect(siti.outstanding).toBe("400000.0000");
    expect(siti.aging.d1_30).toBe("400000.0000");

    const none = (rep.body.bySalesperson as any[]).find((x) => x.salesperson === "Tanpa Penjual");
    expect(none.invoices).toBe(1);
    expect(none.outstanding).toBe("100000.0000");

    expect(rep.body.aging.d1_30).toBe("500000.0000");
    expect(rep.body.aging.d31_60).toBe("1300000.0000");

    const a = (rep.body.rows as any[]).find((x) => x.customer === "PT Maju");
    expect(a.salesperson).toBe("Budi");
    expect(a.days).toBe(55);
    expect(a.bucket).toBe("31_60");
    expect(a.dateDisplay).toBeTruthy();
    expect(rep.body.rows.some((x: any) => x.customer === "PT Lunas")).toBe(false);

    const agg = await call("/api/v1/reports/receivable-aging-by-salesperson?asOf=2026-03-01", { token: s.token, companyId: s.companyId });
    expect(agg.status).toBe(200);
    expect(agg.body.totals.outstanding).toBe("1800000.0000");

    const detail = await call("/api/v1/reports/receivable-aging-by-salesperson-detail?asOf=2026-03-01&salesperson=budi", { token: s.token, companyId: s.companyId });
    expect(detail.status).toBe(200);
    expect(detail.body.rows.length).toBe(2);
    expect(detail.body.rows.every((x: any) => x.salesperson === "Budi")).toBe(true);

    const missing = await call("/api/v1/reports/unpaid-invoices-by-salesperson", { token: s.token, companyId: s.companyId });
    expect(missing.status).toBe(400);
    expect(missing.body.message).toBe("asOf required");
    const bad = await call("/api/v1/reports/unpaid-invoices-by-salesperson?asOf=2026-13-40", { token: s.token, companyId: s.companyId });
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Invalid date");

    const csv1 = await call("/api/v1/reports/export?report=unpaid-invoices-by-salesperson&asOf=2026-03-01", { token: s.token, companyId: s.companyId });
    expect(csv1.status).toBe(200);
    expect(csv1.text).toContain("Penjual,Nomor,Tanggal,Jatuh Tempo,Pelanggan,Status,Piutang,Dibayar,Retur,Uang Muka,Belum Lunas,Hari,Kelompok");
    expect(csv1.text).toContain("Budi");
    expect(csv1.text).toContain("Budi,SI-000002,2026-01-05,2026-01-05,PT Bina,POSTED,500000.0000,200000.0000,0.0000,0.0000,300000.0000,55,31_60");
    const csv2 = await call("/api/v1/reports/export?report=receivable-aging-by-salesperson&asOf=2026-03-01", { token: s.token, companyId: s.companyId });
    expect(csv2.status).toBe(200);
    expect(csv2.text).toContain("Penjual,Jumlah Faktur,Piutang,Dibayar,Belum Lunas,Umur Tertua");
    expect(csv2.text).toContain("Total,4,2000000.0000,200000.0000,1800000.0000");
    const csv3 = await call("/api/v1/reports/export?report=receivable-aging-by-salesperson-detail&asOf=2026-03-01&salesperson=siti", { token: s.token, companyId: s.companyId });
    expect(csv3.status).toBe(200);
    expect(csv3.text).toContain("Penjual,Nomor,Tanggal,Jatuh Tempo,Pelanggan,Belum Lunas,Hari,Kelompok");
    expect(csv3.text).toContain("Siti");
    expect(csv3.text).not.toContain("Budi");
  });
});

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await app?.close();
});
