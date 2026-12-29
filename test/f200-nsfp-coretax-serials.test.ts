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
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body };
}

interface Ctx { token: string; companyId: string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f200${randomUUID()}@example.com`, password: "secret123", companyName: "Pajak F200" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

beforeAll(async () => {
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
}, 60000);

afterAll(async () => { await app?.close(); });

describe("F200 NSFP Coretax 17 digit + tipe serial", () => {
  it("menerima serial CORETAX & LEGACY berdampingan, menolak format/tipe tak valid dan rentang salah", async () => {
    const s = await setup();
    const coretax = await api(s, "/tax-invoice-serials", { prefix: "FP", year: 2026, startNo: 1, endNo: 3, kind: "MAIN", format: "CORETAX" });
    expect(coretax.status, JSON.stringify(coretax.body)).toBe(201);
    expect(coretax.body.kind).toBe("MAIN");
    expect(coretax.body.format).toBe("CORETAX");

    const legacy = await api(s, "/tax-invoice-serials", { prefix: "FP", year: 2026, startNo: 1, endNo: 5, kind: "BACKUP", format: "LEGACY" });
    expect(legacy.status, JSON.stringify(legacy.body)).toBe(201);
    expect(legacy.body.kind).toBe("BACKUP");
    expect(legacy.body.format).toBe("LEGACY");

    // default lama tetap LEGACY/MAIN
    const def = await api(s, "/tax-invoice-serials", { prefix: "OLD", year: 2026, startNo: 1, endNo: 2 });
    expect(def.status).toBe(201);
    expect(def.body.format).toBe("LEGACY");
    expect(def.body.kind).toBe("MAIN");

    expect((await api(s, "/tax-invoice-serials", { prefix: "FP", year: 2026, startNo: 1, endNo: 1, kind: "EXTRA" })).status).toBe(400);
    expect((await api(s, "/tax-invoice-serials", { prefix: "FP", year: 2026, startNo: 1, endNo: 1, format: "NEW" })).status).toBe(400);
    expect((await api(s, "/tax-invoice-serials", { prefix: "FP", year: 2026, startNo: 1, endNo: 1, kind: "MAIN", format: "CORETAX" })).status).toBe(400);
    expect((await api(s, "/tax-invoice-serials", { prefix: "LG", year: 2026, startNo: 1, endNo: 100000000, format: "LEGACY" })).status).toBe(400);
    expect((await api(s, "/tax-invoice-serials", { prefix: "CT", year: 2026, startNo: 1, endNo: 1000000000000, format: "CORETAX" })).status).toBe(400);
    expect((await api(s, "/tax-invoice-serials", { prefix: "ZERO", year: 2026, startNo: 0, endNo: 9 })).status).toBe(400);

    const list = await api(s, "/tax-invoice-serials");
    expect(list.status).toBe(200);
    const fp = list.body.data.filter((x: any) => x.prefix === "FP");
    expect(fp.map((x: any) => x.format).sort()).toEqual(["CORETAX", "LEGACY"]);
  });

  it("menerbitkan NSFP Coretax 17 digit dan bisa memaksa format LEGACY", async () => {
    const s = await setup();
    await api(s, "/tax-invoice-serials", { prefix: "FP", year: 2026, startNo: 1, endNo: 3, format: "CORETAX" });
    await api(s, "/tax-invoice-serials", { prefix: "FP", year: 2026, startNo: 1, endNo: 5, format: "LEGACY" });

    const inv = await api(s, "/tax-invoices", { date: "2026-02-10", direction: "OUT", partnerName: "PT Uji", dpp: 1000000, ppn: 110000, transactionCode: "01" });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    // 01 + 00 + 26 + 00000000001
    expect(inv.body.tax_invoice_no).toBe("01002600000000001");
    expect(inv.body.tax_invoice_no).toHaveLength(17);

    const inv2 = await api(s, "/tax-invoices", { date: "2026-02-11", direction: "OUT", partnerName: "PT Uji", dpp: 500000, ppn: 55000, transactionCode: "01" });
    expect(inv2.status, JSON.stringify(inv2.body)).toBe(201);
    expect(inv2.body.tax_invoice_no).toBe("01002600000000002");

    const legacyInv = await api(s, "/tax-invoices", { date: "2026-02-12", direction: "OUT", partnerName: "PT Lama", dpp: 500000, ppn: 55000, format: "LEGACY" });
    expect(legacyInv.status, JSON.stringify(legacyInv.body)).toBe(201);
    expect(legacyInv.body.tax_invoice_no).toBe("FP-2026-00000001");

    expect((await api(s, "/tax-invoices", { date: "2026-02-12", direction: "OUT", partnerName: "PT X", dpp: 1, format: "BOGUS" })).status).toBe(400);
  });

  it("daftar nomor belum terpakai + filter format/tahun + limit", async () => {
    const s = await setup();
    await api(s, "/tax-invoice-serials", { prefix: "FP", year: 2026, startNo: 1, endNo: 4, format: "CORETAX" });
    await api(s, "/tax-invoice-serials", { prefix: "FP", year: 2026, startNo: 1, endNo: 3, format: "LEGACY" });
    await api(s, "/tax-invoices", { date: "2026-03-01", direction: "OUT", partnerName: "PT A", dpp: 1000, transactionCode: "04" });

    const all = await api(s, "/tax-invoice-serials/unused?year=2026");
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(all.body.totals.serials).toBe(2);
    expect(all.body.totals.remaining).toBe(6); // coretax sisa 3 + legacy 3
    expect(all.body.totals.returned).toBe(6);
    const coretaxNos = all.body.data.filter((x: any) => x.format === "CORETAX").map((x: any) => x.taxInvoiceNo);
    expect(coretaxNos).toEqual(["04002600000000002", "04002600000000003", "04002600000000004"]);

    const onlyLegacy = await api(s, "/tax-invoice-serials/unused?format=LEGACY");
    expect(onlyLegacy.body.totals.serials).toBe(1);
    expect(onlyLegacy.body.data[0].taxInvoiceNo).toBe("FP-2026-00000001");

    const limited = await api(s, "/tax-invoice-serials/unused?limit=2");
    expect(limited.body.totals.returned).toBe(2);
    expect(limited.body.totals.remaining).toBe(6);

    expect((await api(s, "/tax-invoice-serials/unused?format=NOPE")).status).toBe(400);
    expect((await api(s, "/tax-invoice-serials/unused?limit=0")).status).toBe(400);
    expect((await api(s, "/tax-invoice-serials/unused?year=abc")).status).toBe(400);
  });
});
