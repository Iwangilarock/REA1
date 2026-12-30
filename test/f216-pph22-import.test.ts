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

async function call(path: string, opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.companyId) headers["X-Company-Id"] = opts.companyId;
  const method = opts.method ?? (opts.body ? "POST" : "GET");
  const res = await fetch(base + path, { method, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* CSV */ }
  return { status: res.status, body, text, headers: res.headers };
}

interface Ctx { token: string; companyId: string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f216${randomUUID()}@example.com`, password: "secret123", companyName: "F216 PPh 22 Impor" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

async function makeInvoice(s: Ctx): Promise<Record<string, any>> {
  const r = await api(s, "/purchase-invoices", {
    date: "2026-05-01",
    supplierName: "PT Impor F216",
    lines: [{ description: "Mesin impor", qty: 1, unitPrice: 1000 }],
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}

async function balanceOf(s: Ctx, code: string): Promise<number> {
  const tb = await api(s, "/reports/trial-balance");
  const rows = (tb.body.lines ?? []) as any[];
  const row = rows.find((r) => r.code === code);
  return row ? Number(row.balance) : 0;
}

beforeAll(async () => {
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  const a = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${a.port}`;
});

afterAll(async () => {
  await app?.close();
});

describe("F216 PPh 22 Impor pada PPN Impor Valas", () => {
  it("menghitung PPh 22 impor 3,5% non-API / 2,5% API / tarif eksplisit + jurnal Persediaan vs Utang PPh 22", async () => {
    const s = await setup();
    const inv = await makeInvoice(s);

    const noPph = await api(s, "/purchase-import-vats", {
      date: "2026-05-08", purchaseInvoiceId: inv.id, currencyCode: "USD",
      foreignAmount: 100, exchangeRate: 16000, vatRate: 11,
    });
    expect(noPph.status, JSON.stringify(noPph.body)).toBe(201);
    expect(noPph.body.pph22Amount).toBe("0.0000");
    expect(noPph.body.pph22Rate).toBe("0.0000");

    const invBefore = await balanceOf(s, "1300");
    const pphBefore = await balanceOf(s, "2200");

    const nonApi = await api(s, "/purchase-import-vats", {
      date: "2026-05-09", purchaseInvoiceId: inv.id, currencyCode: "USD",
      foreignAmount: 100, exchangeRate: 16000, vatRate: 11, pph22: true, hasApi: false,
    });
    expect(nonApi.status, JSON.stringify(nonApi.body)).toBe(201);
    expect(nonApi.body.hasApi).toBe(false);
    expect(nonApi.body.pph22Rate).toBe("3.5000");
    expect(nonApi.body.pph22Amount).toBe("56000.0000"); // 1.600.000 x 3,5%
    expect((await balanceOf(s, "1300")) - invBefore).toBeCloseTo(56000, 2);
    expect((await balanceOf(s, "2200")) - pphBefore).toBeCloseTo(-56000, 2);

    const withApi = await api(s, "/purchase-import-vats", {
      date: "2026-05-10", purchaseInvoiceId: inv.id, currencyCode: "USD",
      foreignAmount: 100, exchangeRate: 16000, vatRate: 11, pph22: "true", hasApi: "true",
    });
    expect(withApi.status, JSON.stringify(withApi.body)).toBe(201);
    expect(withApi.body.pph22Rate).toBe("2.5000");
    expect(withApi.body.pph22Amount).toBe("40000.0000");

    const explicit = await api(s, "/purchase-import-vats", {
      date: "2026-05-11", purchaseInvoiceId: inv.id, currencyCode: "USD",
      foreignAmount: 100, exchangeRate: 16000, vatRate: 11, pph22Rate: 7.5,
    });
    expect(explicit.status, JSON.stringify(explicit.body)).toBe(201);
    expect(explicit.body.pph22Rate).toBe("7.5000");
    expect(explicit.body.pph22Amount).toBe("120000.0000");

    const badRate = await api(s, "/purchase-import-vats", {
      date: "2026-05-12", purchaseInvoiceId: inv.id, currencyCode: "USD",
      foreignAmount: 100, exchangeRate: 16000, vatRate: 11, pph22: true, pph22Rate: 150,
    });
    expect(badRate.status).toBe(400);
  });

  it("laporan PPh 22 impor: hanya POSTED, filter tanggal, void dikecualikan, CSV", async () => {
    const s = await setup();
    const inv = await makeInvoice(s);
    const a = await api(s, "/purchase-import-vats", {
      date: "2026-05-01", purchaseInvoiceId: inv.id, foreignAmount: 100, exchangeRate: 16000,
      vatRate: 11, pph22: true, hasApi: true,
    });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    const b = await api(s, "/purchase-import-vats", {
      date: "2026-06-01", purchaseInvoiceId: inv.id, foreignAmount: 100, exchangeRate: 16000,
      vatRate: 11, pph22: true, hasApi: false,
    });
    expect(b.status, JSON.stringify(b.body)).toBe(201);
    // tanpa PPh 22 tidak masuk laporan
    await api(s, "/purchase-import-vats", {
      date: "2026-05-02", purchaseInvoiceId: inv.id, foreignAmount: 50, exchangeRate: 16000, vatRate: 11,
    });

    const all = await api(s, "/reports/pph22-import");
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(all.body.count).toBe(2);
    expect(all.body.summary.pph22Amount).toBe("96000.0000"); // 40.000 + 56.000
    expect(all.body.summary.dpp).toBe("3200000.0000");

    const may = await api(s, "/reports/pph22-import?from=2026-05-01&to=2026-05-31");
    expect(may.body.count).toBe(1);
    expect(may.body.rows[0].number).toBe(a.body.number);
    expect(may.body.rows[0].hasApi).toBe(true);

    const badFrom = await api(s, "/reports/pph22-import?from=2026-06-30&to=2026-06-01");
    expect(badFrom.status).toBe(400);

    // void dokumen Mei → hilang dari laporan
    const v = await api(s, `/purchase-import-vats/${a.body.id}/void`, {}, "POST");
    expect(v.status).toBe(201);
    const afterVoid = await api(s, "/reports/pph22-import");
    expect(afterVoid.body.count).toBe(1);
    expect(afterVoid.body.rows[0].number).toBe(b.body.number);

    const csv = await api(s, "/reports/pph22-import.csv?from=2026-06-01&to=2026-06-30");
    expect(csv.status).toBe(200);
    expect(String(csv.headers.get("content-disposition"))).toContain("pph22-import-2026-06-01_2026-06-30.csv");
    expect(csv.text.split(/\r?\n/)[0]).toBe(
      "No Dokumen,Tanggal,Tagihan,Valuta,Nilai Valas,Kurs,DPP,PPN,Punya API,Tarif PPh 22 (%),PPh 22 Impor,Keterangan",
    );
    expect(csv.text).toContain(b.body.number);
    expect(csv.text).toContain("56000.0000");
  });
});
