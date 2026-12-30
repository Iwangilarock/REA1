import { readFileSync } from "node:fs";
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
    body: { email: `f227${randomUUID()}@example.com`, password: "secret123", companyName: "F227 Alamat Pajak" },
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

describe("F227: kelengkapan data pajak perusahaan & alamat lawan faktur pajak", () => {
  it("menyimpan preferensi sumber alamat & toggle referensi, lalu mengisi alamat faktur dari master kontak", async () => {
    const s = await setup();
    const saved = await s.api("/settings", {
      taxAddress: "Jl. Pajak Perusahaan 1",
      taxAddressSource: "CUSTOMER",
      includeTaxInvoiceNumber: true,
      includePurchaseOrderNumber: true,
    }, "PUT");
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.taxAddressSource).toBe("CUSTOMER");
    expect(saved.body.includeTaxInvoiceNumber).toBe(true);
    expect(saved.body.includePurchaseOrderNumber).toBe(true);

    const bad = await s.api("/settings", { taxAddressSource: "OTHER" }, "PUT");
    expect(bad.status).toBe(400);

    const ct = await s.api("/contacts", {
      type: "CUSTOMER", code: "F227-C1", name: "PT Alamat Uji", address: "Jl. Pajak No. 7, Jakarta",
    });
    expect(ct.status, JSON.stringify(ct.body)).toBe(201);

    const inv = await s.api("/tax-invoices", {
      date: "2026-05-01", direction: "OUT", partnerName: "PT Alamat Uji",
      taxInvoiceNo: `010-026-${String(Date.now()).slice(-8)}`,
      dpp: "100000", ppn: "11000",
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    expect(inv.body.partner_address).toBe("Jl. Pajak No. 7, Jakarta");

    const detail = await s.api("/tax-invoices");
    expect(detail.status).toBe(200);
    const row = (detail.body.data as any[]).find((r) => r.id === inv.body.id);
    expect(row.partner_address).toBe("Jl. Pajak No. 7, Jakarta");

    // Alamat eksplisit menang atas master kontak.
    const inv2 = await s.api("/tax-invoices", {
      date: "2026-05-02", direction: "OUT", partnerName: "PT Alamat Uji",
      taxInvoiceNo: `010-026-${String(Date.now() + 1).slice(-8)}`,
      partnerAddress: "Alamat Khusus Faktur", dpp: "100000", ppn: "11000",
    });
    expect(inv2.status, JSON.stringify(inv2.body)).toBe(201);
    expect(inv2.body.partner_address).toBe("Alamat Khusus Faktur");

    // Sumber INVOICE → tidak mengambil alamat kontak.
    const upd = await s.api("/settings", { taxAddressSource: "INVOICE" }, "PUT");
    expect(upd.status).toBe(200);
    const inv3 = await s.api("/tax-invoices", {
      date: "2026-05-03", direction: "OUT", partnerName: "PT Alamat Uji",
      taxInvoiceNo: `010-026-${String(Date.now() + 2).slice(-8)}`,
      dpp: "100000", ppn: "11000",
    });
    expect(inv3.status, JSON.stringify(inv3.body)).toBe(201);
    expect(inv3.body.partner_address).toBe("");
  });

  it("form pengaturan memuat kontrol sumber alamat & toggle referensi", async () => {
    const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
    expect(html).toContain("setTaxAddressSource");
    expect(html).toContain("setIncludeTaxInvoiceNumber");
    expect(html).toContain("setIncludePurchaseOrderNumber");
    expect(html).toContain("Sumber Alamat Faktur Pajak");
  });
});
