import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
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
  const res = await fetch(base + path, {
    method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch {}
  return { status: res.status, body };
}

interface Ctx { token: string; companyId: string; api: (p: string, b?: unknown, m?: string) => Promise<{ status: number; body: any }>; html: (p: string) => Promise<{ status: number; text: string }>; }

async function setup(): Promise<Ctx> {
  const email = `f226-${randomUUID().slice(0, 8)}@example.com`;
  const reg = await call("/api/v1/auth/register", {
    body: { email, password: "secret123", companyName: "F226 Urutan Layout" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (p: string, body?: unknown, method?: string) =>
    call(`/api/v1${p}`, { token, companyId, body, method: method ?? (body !== undefined ? "POST" : "GET") });
  const html = async (p: string) => {
    const res = await fetch(`${base}/api/v1${p}`, { headers: { Authorization: `Bearer ${token}`, "X-Company-Id": companyId } });
    return { status: res.status, text: await res.text() };
  };
  return { token, companyId, api, html };
}

async function makeInvoice(s: Ctx) {
  const res = await s.api("/sales-invoices", {
    date: "2026-05-10",
    customerName: "PT Urutan Layout",
    lines: [{ description: "Barang A", qty: "1", unitPrice: "500000" }],
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

beforeAll(async () => {
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});
afterAll(async () => { if (app) await app.close(); });

describe("F226: urutan ulang (drag-and-drop) dan edit elemen layout cetakan", () => {
  it("urutan layout tersimpan menentukan urutan cetak; PATCH membalik urutan", async () => {
    const s = await setup();
    const inv = await makeInvoice(s);
    const t = await s.api("/print-templates", {
      docType: "SALES_INVOICE", name: "Urut A-B",
      layout: [
        { type: "TEXT", text: "PENANDA-PERTAMA", placement: "HEADER" },
        { type: "TEXT", text: "PENANDA-KEDUA", placement: "HEADER" },
      ],
    });
    expect(t.status, JSON.stringify(t.body)).toBe(201);
    const r1 = await s.html(`/print/SALES_INVOICE/${inv.id}?templateId=${t.body.id}`);
    expect(r1.status).toBe(200);
    expect(r1.text.indexOf("PENANDA-PERTAMA")).toBeGreaterThan(-1);
    expect(r1.text.indexOf("PENANDA-PERTAMA")).toBeLessThan(r1.text.indexOf("PENANDA-KEDUA"));

    const swapped = [...t.body.layout].reverse();
    const p = await s.api(`/print-templates/${t.body.id}`, { layout: swapped }, "PATCH");
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.layout.map((e: any) => e.text)).toEqual(["PENANDA-KEDUA", "PENANDA-PERTAMA"]);

    const r2 = await s.html(`/print/SALES_INVOICE/${inv.id}?templateId=${t.body.id}`);
    expect(r2.text.indexOf("PENANDA-KEDUA")).toBeLessThan(r2.text.indexOf("PENANDA-PERTAMA"));
  });

  it("UI editor menyediakan seret-urut (draggable), tombol Edit, dan simpan di tempat", () => {
    const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
    expect(html).toContain('draggable="true"');
    expect(html).toContain("data-pt-el-row");
    expect(html).toContain("data-pt-el-edit");
    expect(html).toContain("ondragstart");
    expect(html).toContain("ondrop");
    expect(html).toContain("Simpan Elemen");
    expect(html).toContain("ptEditingEl");
    expect(html).toContain("ptLayout[settingsState.ptEditingEl] = el");
  });
});
