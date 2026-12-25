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
  const res = await fetch(base + path, {
    method,
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body };
}

interface Ctx { token: string; companyId: string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f28${randomUUID()}@example.com`, password: "secret123", companyName: "Cetak F28" },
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
  return { status: res.status, text: await res.text(), type: res.headers.get("content-type") ?? "" };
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
  await app?.close();
});

describe("F28 delivery terms (Syarat Pengiriman / FOB)", () => {
  it("CRUD, duplicate code, and validation", async () => {
    const s = await setup();
    const empty = await api(s, "/delivery-terms");
    expect(empty.status).toBe(200);
    expect(empty.body.data).toEqual([]);

    const missing = await api(s, "/delivery-terms", { code: "FOB", name: "" });
    expect(missing.status).toBe(400);
    expect(missing.body.message ?? missing.body.error?.message).toBe("code and name required");

    const created = await api(s, "/delivery-terms", { code: "fob", name: "FOB Jakarta", description: "Pelabuhan Tanjung Priok" });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.code).toBe("FOB");
    expect(created.body.name).toBe("FOB Jakarta");
    expect(created.body.isActive).toBe(true);

    const dup = await api(s, "/delivery-terms", { code: "FOB", name: "Lain" });
    expect(dup.status).toBe(400);
    expect(dup.body.message ?? dup.body.error?.message).toBe("Delivery term code already exists");

    const upd = await api(s, `/delivery-terms/${created.body.id}`, { name: "FOB Priok", isActive: false }, "PATCH");
    expect(upd.status).toBe(200);
    expect(upd.body.name).toBe("FOB Priok");
    expect(upd.body.isActive).toBe(false);

    const notFound = await api(s, `/delivery-terms/${randomUUID()}`, { name: "x" }, "PATCH");
    expect(notFound.status).toBe(404);
    expect(notFound.body.message ?? notFound.body.error?.message).toBe("Delivery term not found");
  });

  it("sales order and invoice store delivery term + FOB", async () => {
    const s = await setup();
    const term = await api(s, "/delivery-terms", { code: "CIF", name: "CIF Shanghai" });
    expect(term.status).toBe(201);

    const badFob = await api(s, "/sales-orders", {
      date: "2026-12-01", customerName: "PT Maju", fob: "XYZ",
      lines: [{ description: "Pump", qty: "1", unitPrice: "1000000" }],
    });
    expect(badFob.status).toBe(400);
    expect(badFob.body.message ?? badFob.body.error?.message).toBe("Invalid FOB term");

    const so = await api(s, "/sales-orders", {
      date: "2026-12-01", customerName: "PT Maju", fob: "cif",
      deliveryTermId: term.body.id,
      lines: [{ description: "Pump", qty: "2", unitPrice: "1000000" }],
    });
    expect(so.status, JSON.stringify(so.body)).toBe(201);
    expect(so.body.fob).toBe("CIF");
    expect(so.body.deliveryTermId).toBe(term.body.id);

    const soList = await api(s, "/sales-orders");
    const row = (soList.body.data as any[]).find((x) => x.id === so.body.id);
    expect(row.fob).toBe("CIF");
    expect(row.delivery_term_name).toBe("CIF Shanghai");

    const soGet = await api(s, `/sales-orders/${so.body.id}`);
    expect(soGet.body.fob).toBe("CIF");
    expect(soGet.body.delivery_term_name).toBe("CIF Shanghai");

    const upd = await api(s, `/sales-orders/${so.body.id}`, { fob: "FOB" }, "PATCH");
    expect(upd.status).toBe(200);
    const soGet2 = await api(s, `/sales-orders/${so.body.id}`);
    expect(soGet2.body.fob).toBe("FOB");
    expect(soGet2.body.delivery_term_id).toBe(term.body.id);

    const inv = await api(s, "/sales-invoices", {
      date: "2026-12-02", customerName: "PT Maju", fob: "CIF", deliveryTermId: term.body.id,
      lines: [{ description: "Pump", qty: "2", unitPrice: "1000000" }],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    expect(inv.body.fob).toBe("CIF");
    expect(inv.body.deliveryTermName).toBe("CIF Shanghai");

    const invGet = await api(s, `/sales-invoices/${inv.body.id}`);
    expect(invGet.body.fob).toBe("CIF");
    expect(invGet.body.delivery_term_name).toBe("CIF Shanghai");

    const invList = await api(s, "/sales-invoices");
    const invRow = (invList.body.data as any[]).find((x) => x.id === inv.body.id);
    expect(invRow.fob).toBe("CIF");
    expect(invRow.delivery_term_name).toBe("CIF Shanghai");
  });
});

describe("F28 Desain Cetakan (print templates + render)", () => {
  it("default template applies, copy count repeats and escapes text", async () => {
    const s = await setup();
    await api(s, "/settings", { address: "Jl. Raya 1", phone: "021-555", email: "a@b.id", npwp: "01.234.567.8-000.000" }, "PUT");
    const term = await api(s, "/delivery-terms", { code: "FOB", name: "FOB Tanjung Priok" });

    const inv = await api(s, "/sales-invoices", {
      date: "2026-12-03", customerName: "PT <Maju & Co>", fob: "FOB", deliveryTermId: term.body.id,
      taxAmount: "110000",
      lines: [{ description: "Pump <A>", qty: "1", unitPrice: "1100000" }],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);

    const plain = await html(s, `/print/SALES_INVOICE/${inv.body.id}`);
    expect(plain.status).toBe(200);
    expect(plain.type).toContain("text/html");
    expect(plain.text).toContain("INVOICE");
    expect(plain.text).toContain("Pump &lt;A&gt;");
    expect(plain.text).toContain("PT &lt;Maju &amp; Co&gt;");
    expect(plain.text).toContain("FOB Tanjung Priok");
    expect(plain.text).toContain("FOB");
    expect(plain.text).toContain("NPWP: 01.234.567.8-000.000");
    expect(plain.text).not.toContain("Lembar 1 / 2");

    const badType = await api(s, "/print-templates", { docType: "NOPE", name: "x" });
    expect(badType.status).toBe(400);
    const badPaper = await api(s, "/print-templates", { docType: "SALES_INVOICE", name: "x", paperSize: "B5" });
    expect(badPaper.status).toBe(400);
    expect(badPaper.body.message ?? badPaper.body.error?.message).toBe("Invalid paper size");
    const badCopy = await api(s, "/print-templates", { docType: "SALES_INVOICE", name: "x", copyCount: 9 });
    expect(badCopy.status).toBe(400);

    const t1 = await api(s, "/print-templates", {
      docType: "SALES_INVOICE", name: "Invoice 2 Ply", headerText: "Asli untuk pelanggan",
      footerText: "Terima kasih", paperSize: "A5", copyCount: 2, showTax: false, isDefault: true,
    });
    expect(t1.status, JSON.stringify(t1.body)).toBe(201);
    expect(t1.body.docType).toBe("SALES_INVOICE");
    expect(t1.body.copyCount).toBe(2);
    expect(t1.body.isDefault).toBe(true);
    expect(t1.body.showTax).toBe(false);

    const dup = await api(s, "/print-templates", { docType: "SALES_INVOICE", name: "Invoice 2 Ply" });
    expect(dup.status).toBe(400);
    expect(dup.body.message ?? dup.body.error?.message).toBe("Print template name already exists");

    const t2 = await api(s, "/print-templates", {
      docType: "SALES_INVOICE", name: "Invoice 1 Ply", headerText: "Template 1 Ply", isDefault: true,
    });
    expect(t2.status).toBe(201);
    const listed = await api(s, "/print-templates?docType=SALES_INVOICE");
    expect(listed.status).toBe(200);
    expect((listed.body.data as any[]).length).toBe(2);
    const defaults = (listed.body.data as any[]).filter((t) => t.isDefault);
    expect(defaults.length).toBe(1);
    expect(defaults[0].id).toBe(t2.body.id);

    const rendered = await html(s, `/print/SALES_INVOICE/${inv.body.id}?templateId=${t1.body.id}`);
    expect(rendered.status).toBe(200);
    expect(rendered.text).toContain("Asli untuk pelanggan");
    expect(rendered.text).toContain("Terima kasih");
    expect(rendered.text).toContain("size: A5");
    expect(rendered.text).toContain("Lembar 1 / 2");
    expect(rendered.text).toContain("Lembar 2 / 2");
    expect(rendered.text).not.toContain("Pajak");

    const mismatch = await html(s, `/print/SALES_ORDER/${inv.body.id}?templateId=${t1.body.id}`);
    expect(mismatch.status).toBe(400);
    expect(JSON.parse(mismatch.text).message ?? JSON.parse(mismatch.text).error?.message).toBe("Print template doc type mismatch");

    const upd = await api(s, `/print-templates/${t1.body.id}`, { copyCount: 3, showTax: true }, "PATCH");
    expect(upd.status).toBe(200);
    expect(upd.body.copyCount).toBe(3);
    expect(upd.body.showTax).toBe(true);

    const del = await api(s, `/print-templates/${t1.body.id}`, undefined, "DELETE");
    expect(del.status).toBe(200);
    const notFound = await api(s, `/print-templates/${randomUUID()}`, { name: "x" }, "PATCH");
    expect(notFound.status).toBe(404);

    // default template was deleted above? no — t2 remains default
    const after = await html(s, `/print/SALES_INVOICE/${inv.body.id}`);
    expect(after.status).toBe(200);
    expect(after.text).toContain("Template 1 Ply");
  });
});
