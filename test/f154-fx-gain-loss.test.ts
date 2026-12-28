import "reflect-metadata";
import { randomUUID } from "node:crypto";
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

interface Ctx { token: string; companyId: string; bank: string; itemId: string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f154${randomUUID()}@example.com`, password: "secret123", companyName: "F154 Selisih Kurs" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const banks = await call("/api/v1/bank-accounts", { token, companyId });
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!.id;
  const item = await call("/api/v1/items", {
    token, companyId, body: { code: "BRG-154", name: "Barang F154", unit: "PCS", sellingPrice: "100000" },
  });
  expect(item.status, JSON.stringify(item.body)).toBe(201);
  return { token, companyId, bank, itemId: item.body.id as string };
}

function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
});

afterAll(async () => { await app.close(); });

describe("F154 laporan laba/rugi selisih kurs terealisasi & tidak terealisasi", () => {
  it("terealisasi: selisih kurs penerimaan valas terhadap kurs faktur", async () => {
    const s = await setup();
    const inv = await api(s, "/sales-invoices", {
      date: "2026-03-03", customerName: "PT Pelanggan USD",
      currencyCode: "USD", exchangeRate: "15000",
      lines: [{ itemId: s.itemId, description: "Barang", qty: 1, unitPrice: "1000" }],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    const rc = await api(s, "/sales-receipts", {
      invoiceId: inv.body.id, bankAccountId: s.bank, date: "2026-03-10",
      amount: "500", currencyCode: "USD", exchangeRate: "16000",
    });
    expect(rc.status, JSON.stringify(rc.body)).toBe(201);

    const rep = await api(s, "/reports/fx-gain-loss?from=2026-03-01&to=2026-03-31&asOf=2026-03-31");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.realized.rows.length).toBe(1);
    const row = rep.body.realized.rows[0];
    expect(row.kind).toBe("TEREALISASI");
    expect(row.currency).toBe("USD");
    expect(row.foreignAmount).toBe("500.0000");
    expect(Number(row.gainLoss)).toBe(500000); // 500 × (16000 − 15000)
    expect(Number(rep.body.realized.totals.gain)).toBe(500000);
    expect(Number(rep.body.totals.realizedNet)).toBe(500000);

    // di luar rentang tanggal: baris terealisasi tidak muncul
    const out = await api(s, "/reports/fx-gain-loss?from=2026-04-01&to=2026-04-30&asOf=2026-04-30");
    expect(out.status, JSON.stringify(out.body)).toBe(200);
    expect(out.body.realized.rows.length).toBe(0);
  });

  it("tidak terealisasi: revaluasi saldo akun valas pada kurs asOf", async () => {
    const s = await setup();
    const acct = await api(s, "/fx-accounts", { bankAccountId: s.bank, currencyCode: "USD" });
    expect(acct.status, JSON.stringify(acct.body)).toBe(201);
    const tx = await api(s, "/fx-transactions", {
      fxAccountId: acct.body.id, date: "2026-01-10", type: "IN",
      qty: "100", rate: "16000", counterAccountCode: "3100",
    });
    expect(tx.status, JSON.stringify(tx.body)).toBe(201);
    const rate = await api(s, "/currencies/rates", { currencyCode: "USD", date: "2026-01-31", rate: "16500" });
    expect(rate.status, JSON.stringify(rate.body)).toBe(201);

    const rep = await api(s, "/reports/fx-gain-loss?asOf=2026-01-31");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.unrealized.rows.length).toBe(1);
    const row = rep.body.unrealized.rows[0];
    expect(row.kind).toBe("TIDAK TEREALISASI");
    expect(row.currency).toBe("USD");
    expect(row.foreignAmount).toBe("100.0000");
    expect(Number(row.baseAmount)).toBe(1600000);
    expect(Number(row.revaluedAmount)).toBe(1650000);
    expect(Number(row.gainLoss)).toBe(50000);
    expect(Number(rep.body.totals.unrealizedGain)).toBe(50000);
    expect(Number(rep.body.totals.net)).toBe(50000);

    // filter mata uang lain menyembunyikan baris USD
    const other = await api(s, "/reports/fx-gain-loss?asOf=2026-01-31&currency=EUR");
    expect(other.status, JSON.stringify(other.body)).toBe(200);
    expect(other.body.unrealized.rows.length).toBe(0);
  });

  it("validasi tanggal & CSV export", async () => {
    const s = await setup();
    const bad = await api(s, "/reports/fx-gain-loss?from=2026-05-01&to=2026-04-01");
    expect(bad.status).toBe(400);
    const badDate = await api(s, "/reports/fx-gain-loss?asOf=2026-13-40");
    expect(badDate.status).toBe(400);
    const res = await fetch(`${base}/api/v1/reports/export?report=fx-gain-loss&from=2026-01-01&to=2026-12-31&asOf=2026-12-31`, {
      headers: { Authorization: `Bearer ${s.token}`, "X-Company-Id": s.companyId },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Laba/Rugi");
  });
});
