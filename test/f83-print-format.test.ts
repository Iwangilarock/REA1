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
    body: { email: `f83${randomUUID()}@example.com`, password: "secret123", companyName: "Format F83" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

async function html(s: Ctx, path: string) {
  const res = await fetch(`${base}/api/v1${path}`, {
    headers: { Authorization: `Bearer ${s.token}`, "X-Company-Id": s.companyId },
  });
  return { status: res.status, text: await res.text() };
}

async function makeInvoice(s: Ctx) {
  const inv = await api(s, "/sales-invoices", {
    date: "2026-12-05", customerName: "Pelanggan Format",
    lines: [
      { description: "Barang A", qty: "2", unitPrice: "1234567.89" },
      { description: "Barang B", qty: "1234.5", unitPrice: "10" },
    ],
  });
  expect(inv.status, JSON.stringify(inv.body)).toBe(201);
  return inv.body;
}

beforeAll(async () => {
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});

afterAll(async () => {
  await app?.close();
});

describe("F83 format angka & tanggal pada desain cetakan", () => {
  it("default: format Indonesia dan tanggal YYYY-MM-DD", async () => {
    const s = await setup();
    const inv = await makeInvoice(s);
    const t = await api(s, "/print-templates", {
      docType: "SALES_INVOICE", name: "Default",
      layout: [
        { type: "TEXT", text: "{{doc_date}}|{{subtotal}}|{{total}}", placement: "BODY" },
        { type: "TABLE", columns: ["qty", "unitPrice", "amount"], placement: "BODY" },
      ],
    });
    expect(t.status, JSON.stringify(t.body)).toBe(201);
    const r = await html(s, `/print/SALES_INVOICE/${inv.id}?templateId=${t.body.id}`);
    expect(r.status).toBe(200);
    expect(r.text).toContain("2026-12-05|2.481.480,78|2.481.480,78");
    expect(r.text).toContain("1.234,5");
    expect(r.text).toContain("2.469.135,78");
    expect(r.text).not.toContain("2,481,480.78");
    expect(r.text).toContain("<td>: 2026-12-05</td>");
  });

  it("mengikuti pengaturan EN dan DD/MM/YYYY", async () => {
    const s = await setup();
    const inv = await makeInvoice(s);
    const upd = await api(s, "/settings", { decimalFormat: "EN", dateFormat: "DD/MM/YYYY" }, "PUT");
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body.decimalFormat).toBe("EN");
    expect(upd.body.dateFormat).toBe("DD/MM/YYYY");

    const t = await api(s, "/print-templates", {
      docType: "SALES_INVOICE", name: "EN",
      layout: [
        { type: "TEXT", text: "Tanggal {{doc_date}} Total {{total}}", placement: "HEADER" },
        { type: "TABLE", columns: ["qty", "unitPrice", "amount"], placement: "BODY" },
      ],
    });
    expect(t.status, JSON.stringify(t.body)).toBe(201);
    const r = await html(s, `/print/SALES_INVOICE/${inv.id}?templateId=${t.body.id}`);
    expect(r.status).toBe(200);
    expect(r.text).toContain("Tanggal 05/12/2026 Total 2,481,480.78");
    expect(r.text).toContain("1,234.5");
    expect(r.text).toContain("1,234,567.89");
    expect(r.text).toContain("2,469,135.78");
    expect(r.text).toContain("<td>: 05/12/2026</td>");
    expect(r.text).not.toContain("2.481.480,78");
    expect(r.text).not.toContain("2026-12-05");
  });

  it("menolak nilai format tidak valid", async () => {
    const s = await setup();
    const badDec = await api(s, "/settings", { decimalFormat: "FR" }, "PUT");
    expect(badDec.status).toBe(400);
    expect(badDec.body.message ?? badDec.body.error?.message).toBe("Invalid decimalFormat");
    const badDate = await api(s, "/settings", { dateFormat: "MM/DD/YYYY" }, "PUT");
    expect(badDate.status).toBe(400);
    expect(badDate.body.message ?? badDate.body.error?.message).toBe("Invalid date format");
  });
});
