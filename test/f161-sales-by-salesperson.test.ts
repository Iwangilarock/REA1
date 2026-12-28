// F161: Laporan Penjualan per Tenaga Penjual (faktur, retur, ringkasan, per barang) + CSV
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
    body: { email: `f161-${seq}-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: `F161 ${seq}` },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const budi = await call("/api/v1/salespersons", { token, companyId, body: { code: "S1", name: "Budi", commissionPercent: "5" } });
  expect(budi.status, JSON.stringify(budi.body)).toBe(201);
  const siti = await call("/api/v1/salespersons", { token, companyId, body: { code: "S2", name: "Siti", commissionPercent: "5" } });
  expect(siti.status, JSON.stringify(siti.body)).toBe(201);
  return { token, companyId, budiId: budi.body.id as string, sitiId: siti.body.id as string };
}

describe("F161 laporan per tenaga penjual", () => {
  it("aggregates invoices, returns, summary, items and CSV", async () => {
    const s = await setup();
    const inv1 = await call("/api/v1/sales-invoices", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-05-10", customerName: "PT Maju", salespersonId: s.budiId, discountAmount: "20000",
        lines: [{ description: "Pump A", qty: "2", unitPrice: "100000" }],
      },
    });
    expect(inv1.status, JSON.stringify(inv1.body)).toBe(201);
    const inv2 = await call("/api/v1/sales-invoices", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-05-11", customerName: "PT Sejahtera", salespersonId: s.sitiId,
        lines: [{ description: "Pump B", qty: "1", unitPrice: "500000" }],
      },
    });
    expect(inv2.status, JSON.stringify(inv2.body)).toBe(201);
    const inv3 = await call("/api/v1/sales-invoices", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-06-02", customerName: "PT Juni",
        lines: [{ description: "Tanpa Penjual", qty: "1", unitPrice: "30000" }],
      },
    });
    expect(inv3.status, JSON.stringify(inv3.body)).toBe(201);

    const ret = await call("/api/v1/sales-returns", {
      token: s.token,
      companyId: s.companyId,
      body: { invoiceId: inv1.body.id, date: "2026-05-12", lines: [{ description: "Retur", qty: "1", unitPrice: "100000" }] },
    });
    expect(ret.status, JSON.stringify(ret.body)).toBe(201);

    const rep = await call("/api/v1/reports/sales-by-salesperson?from=2026-05-01&to=2026-05-31", { token: s.token, companyId: s.companyId });
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.totals.invoices).toBe(2);
    expect(rep.body.totals.returns).toBe(1);
    expect(rep.body.totals.qty).toBe("3.0000");
    expect(rep.body.totals.total).toBe("680000.0000");
    expect(rep.body.totals.returnsTotal).toBe("100000.0000");
    expect(rep.body.totals.net).toBe("580000.0000");
    expect(rep.body.rows.length).toBe(2);
    expect(rep.body.returns.length).toBe(1);
    expect(rep.body.returns[0].salesperson).toBe("Budi");

    const byName = Object.fromEntries((rep.body.bySalesperson as any[]).map((x) => [x.salesperson, x]));
    expect(byName["Siti"].total).toBe("500000.0000");
    expect(byName["Budi"].total).toBe("180000.0000");
    expect(byName["Budi"].returns).toBe("100000.0000");
    expect(byName["Budi"].net).toBe("80000.0000");
    expect(byName["Budi"].discount).toBe("20000.0000");

    const itemBudi = (rep.body.byItem as any[]).find((x) => x.salesperson === "Budi");
    expect(itemBudi.itemName).toBe("Pump A");
    expect(itemBudi.qty).toBe("2.0000");
    expect(itemBudi.amount).toBe("200000.0000");

    // filter penjual
    const filtered = await call("/api/v1/reports/sales-by-salesperson?from=2026-05-01&to=2026-05-31&salesperson=budi", { token: s.token, companyId: s.companyId });
    expect(filtered.status, JSON.stringify(filtered.body)).toBe(200);
    expect(filtered.body.rows.length).toBe(1);
    expect(filtered.body.rows[0].salesperson).toBe("Budi");
    expect(filtered.body.returns.length).toBe(1);
    expect(filtered.body.totals.total).toBe("180000.0000");

    // rentang di luar data
    const empty = await call("/api/v1/reports/sales-by-salesperson?from=2027-01-01&to=2027-01-31", { token: s.token, companyId: s.companyId });
    expect(empty.status).toBe(200);
    expect(empty.body.rows.length).toBe(0);
    expect(empty.body.totals.net).toBe("0.0000");

    // tanggal invalid
    const bad = await call("/api/v1/reports/sales-by-salesperson?from=2026-13-40", { token: s.token, companyId: s.companyId });
    expect(bad.status).toBe(400);

    // CSV
    const csv1 = await call("/api/v1/reports/export?report=sales-by-salesperson&from=2026-05-01&to=2026-05-31", { token: s.token, companyId: s.companyId });
    expect(csv1.status).toBe(200);
    expect(csv1.text).toContain("Penjual,Jumlah Faktur,Qty,Subtotal,Diskon,Pajak,PPh 23,Total,Retur,Pajak Retur,Neto");
    expect(csv1.text).toContain("Budi,1,2.0000,180000.0000,20000.0000");
    const csv2 = await call("/api/v1/reports/export?report=sales-by-salesperson-detail&from=2026-05-01&to=2026-05-31&salesperson=Siti", { token: s.token, companyId: s.companyId });
    expect(csv2.status).toBe(200);
    expect(csv2.text).toContain("Penjual,Nomor,Tanggal,Pelanggan,Status");
    expect(csv2.text).toContain("Siti");
    expect(csv2.text).not.toContain("Budi");
    const csv3 = await call("/api/v1/reports/export?report=sales-by-salesperson-items&from=2026-05-01&to=2026-05-31", { token: s.token, companyId: s.companyId });
    expect(csv3.status).toBe(200);
    expect(csv3.text).toContain("Penjual,Kode Item,Nama Item,Qty,Nilai");
    expect(csv3.text).toContain("Pump B,1.0000,500000.0000");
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
