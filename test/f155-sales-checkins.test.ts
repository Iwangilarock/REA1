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
  const method = opts.method ?? (opts.body ? "POST" : "GET");
  const res = await fetch(base + path, { method, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

interface Ctx { token: string; companyId: string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f155${randomUUID()}@example.com`, password: "secret123", companyName: "F155 Check In" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});

afterAll(async () => { await app.close(); });

describe("F155 laporan check in per karyawan (tenaga penjual)", () => {
  it("rekap per sales: jumlah check-in, pelanggan, transaksi, nilai", async () => {
    const s = await setup();
    const sp1 = await api(s, "/salespersons", { code: "SP1", name: "Budi Sales" });
    expect(sp1.status, JSON.stringify(sp1.body)).toBe(201);
    const sp2 = await api(s, "/salespersons", { code: "SP2", name: "Sari Sales" });
    expect(sp2.status, JSON.stringify(sp2.body)).toBe(201);

    const c1 = await api(s, "/sales-checkins", {
      salesId: sp1.body.id, customerName: "Toko A", branch: "Jakarta",
      checkedAt: "2026-06-01T08:30:00Z",
      transactions: [{ docType: "SALES_ORDER", docNumber: "SO-001", amount: "150000" }],
    });
    expect(c1.status, JSON.stringify(c1.body)).toBe(201);
    const c2 = await api(s, "/sales-checkins", {
      salesId: sp1.body.id, customerName: "Toko B", branch: "Jakarta",
      checkedAt: "2026-06-02T09:00:00Z",
      transactions: [
        { docType: "SALES_ORDER", docNumber: "SO-002", amount: "50000" },
        { docType: "SALES_INVOICE", docNumber: "INV-002", amount: "25000" },
      ],
    });
    expect(c2.status, JSON.stringify(c2.body)).toBe(201);
    const c3 = await api(s, "/sales-checkins", {
      salesId: sp2.body.id, customerName: "Toko A", branch: "Bandung",
      checkedAt: "2026-06-03T10:00:00Z",
    });
    expect(c3.status, JSON.stringify(c3.body)).toBe(201);

    const rep = await api(s, "/reports/sales-checkins?from=2026-06-01&to=2026-06-30");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.rows.length).toBe(3);
    expect(rep.body.bySales.length).toBe(2);
    const budi = (rep.body.bySales as any[]).find((x) => x.salesName === "Budi Sales");
    expect(budi.checkins).toBe(2);
    expect(budi.customers).toBe(2);
    expect(budi.transactions).toBe(3);
    expect(Number(budi.amount)).toBe(225000);
    const sari = (rep.body.bySales as any[]).find((x) => x.salesName === "Sari Sales");
    expect(sari.checkins).toBe(1);
    expect(sari.customers).toBe(1);
    expect(sari.transactions).toBe(0);
    expect(rep.body.totals.checkins).toBe(3);
    expect(rep.body.totals.employees).toBe(2);
    expect(rep.body.totals.customers).toBe(2);
    expect(rep.body.totals.transactions).toBe(3);
    expect(Number(rep.body.totals.amount)).toBe(225000);

    // filter nama sales
    const budiOnly = await api(s, "/reports/sales-checkins?from=2026-06-01&to=2026-06-30&sales=Budi");
    expect(budiOnly.status, JSON.stringify(budiOnly.body)).toBe(200);
    expect(budiOnly.body.rows.length).toBe(2);
    expect(budiOnly.body.bySales.length).toBe(1);
    expect(budiOnly.body.totals.checkins).toBe(2);

    // di luar rentang tanggal
    const out = await api(s, "/reports/sales-checkins?from=2026-07-01&to=2026-07-31");
    expect(out.status, JSON.stringify(out.body)).toBe(200);
    expect(out.body.rows.length).toBe(0);
    expect(out.body.bySales.length).toBe(0);
    expect(Number(out.body.totals.amount)).toBe(0);
  });

  it("validasi tanggal & CSV export", async () => {
    const s = await setup();
    const bad = await api(s, "/reports/sales-checkins?from=2026-06-10&to=2026-06-01");
    expect(bad.status).toBe(400);
    const badDate = await api(s, "/reports/sales-checkins?from=2026-13-40");
    expect(badDate.status).toBe(400);
    await api(s, "/sales-checkins", {
      salesId: null, salesName: "Joko Sales", customerName: "Toko C", branch: "Bogor",
      checkedAt: "2026-06-05T08:00:00Z",
      transactions: [{ docType: "SALES_ORDER", docNumber: "SO-009", amount: "10000" }],
    });
    const res = await fetch(`${base}/api/v1/reports/export?report=sales-checkins&from=2026-06-01&to=2026-06-30`, {
      headers: { Authorization: `Bearer ${s.token}`, "X-Company-Id": s.companyId },
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("Karyawan");
    expect(text).toContain("Joko Sales");
    expect(text).toContain("Jumlah");
  });
});
