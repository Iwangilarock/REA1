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
let seq = 0;

async function setup() {
  seq++;
  const r = await fetch(base + "/api/v1/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: `f202-${seq}-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: `F202 ${seq}` }),
  });
  const body = (await r.json()) as any;
  expect(r.status).toBe(201);
  return { token: body.token as string, companyId: body.company.id as string };
}

async function api(s: { token: string; companyId: string }, path: string, body?: unknown, method?: string) {
  const r = await fetch(base + "/api/v1" + path, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${s.token}`, "X-Company-Id": s.companyId },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let parsed: any = text;
  try { parsed = JSON.parse(text); } catch {}
  return { status: r.status, body: parsed };
}

async function makeSalesInvoice(s: { token: string; companyId: string }, date = "2026-02-10") {
  const r = await api(s, "/sales-invoices", {
    date,
    customerName: "Pelanggan Retur",
    taxAmount: "0",
    lines: [{ description: "Barang", qty: "1", unitPrice: "1000000" }],
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string };
}

async function makePurchaseInvoice(s: { token: string; companyId: string }, date = "2026-02-10") {
  const r = await api(s, "/purchase-invoices", {
    date,
    supplierName: "Supplier Retur",
    taxAmount: "0",
    lines: [{ description: "Barang", qty: "1", unitPrice: "1000000" }],
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string };
}

async function makeSalesReturn(s: { token: string; companyId: string }, invoiceId: string, taxAmount = "11000", date = "2026-02-15") {
  const r = await api(s, "/sales-returns", {
    invoiceId,
    date,
    taxAmount,
    lines: [{ description: "Retur", qty: "1", unitPrice: "100000" }],
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string; total: string; taxAmount: string };
}

async function makePurchaseReturn(s: { token: string; companyId: string }, invoiceId: string, taxAmount = "11000", date = "2026-02-15") {
  const r = await api(s, "/purchase-returns", {
    invoiceId,
    date,
    taxAmount,
    lines: [{ description: "Retur", qty: "1", unitPrice: "100000" }],
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string; total: string; taxAmount: string };
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});
afterAll(async () => { await app?.close(); });

describe("F202 Nota Retur Pajak PPN", () => {
  it("menerbitkan nota retur keluaran dari retur penjualan ber-PPN", async () => {
    const s = await setup();
    const inv = await makeSalesInvoice(s);
    const ret = await makeSalesReturn(s, inv.id);
    const r = await api(s, "/tax-return-notes", {
      returnType: "SALES",
      returnId: ret.id,
      counterpartNpwp: "0123456789012345",
      memo: "Retur barang rusak",
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.number).toBe("NR-000001");
    expect(r.body.direction).toBe("OUTPUT");
    expect(r.body.returnType).toBe("SALES");
    expect(r.body.returnId).toBe(ret.id);
    expect(r.body.returnNumber).toBe(ret.number);
    expect(r.body.invoiceNumber).toBe(inv.number);
    expect(r.body.counterpartName).toBe("Pelanggan Retur");
    expect(r.body.counterpartNpwp).toBe("0123456789012345");
    expect(Number(r.body.dpp)).toBe(100000);
    expect(Number(r.body.ppn)).toBe(11000);
    expect(r.body.status).toBe("POSTED");

    const dup = await api(s, "/tax-return-notes", { returnType: "SALES", returnId: ret.id });
    expect(dup.status).toBe(400);

    const list = await api(s, "/tax-return-notes?direction=OUTPUT");
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(1);
    expect(list.body.data[0].number).toBe("NR-000001");
  });

  it("menerbitkan nota retur masukan dari retur pembelian dengan prefix NRI", async () => {
    const s = await setup();
    const inv = await makePurchaseInvoice(s);
    const ret = await makePurchaseReturn(s, inv.id);
    const r = await api(s, "/tax-return-notes", { returnType: "PURCHASE", returnId: ret.id });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.number).toBe("NRI-000001");
    expect(r.body.direction).toBe("INPUT");
    expect(r.body.counterpartName).toBe("Supplier Retur");
    expect(Number(r.body.dpp)).toBe(100000);
    expect(Number(r.body.ppn)).toBe(11000);
  });

  it("menolak retur tanpa PPN, tanggal sebelum faktur asal, tipe tidak valid, dan retur tak dikenal", async () => {
    const s = await setup();
    const inv = await makeSalesInvoice(s, "2026-02-10");
    const zeroRet = await makeSalesReturn(s, inv.id, "0");
    const noVat = await api(s, "/tax-return-notes", { returnType: "SALES", returnId: zeroRet.id });
    expect(noVat.status).toBe(400);

    const ret = await makeSalesReturn(s, inv.id, "11000", "2026-02-15");
    const early = await api(s, "/tax-return-notes", { returnType: "SALES", returnId: ret.id, date: "2026-02-01" });
    expect(early.status).toBe(400);

    const badType = await api(s, "/tax-return-notes", { returnType: "OTHER", returnId: ret.id });
    expect(badType.status).toBe(400);

    const missing = await api(s, "/tax-return-notes", { returnType: "SALES", returnId: randomUUID() });
    expect(missing.status).toBe(404);

    const badDir = await api(s, "/tax-return-notes?direction=SIDEWAYS");
    expect(badDir.status).toBe(400);
  });

  it("void nota retur dan izinkan penerbitan ulang; nomor kustom unik", async () => {
    const s = await setup();
    const inv = await makeSalesInvoice(s);
    const ret = await makeSalesReturn(s, inv.id);
    const first = await api(s, "/tax-return-notes", { returnType: "SALES", returnId: ret.id, number: "NR-MANUAL-1" });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.number).toBe("NR-MANUAL-1");

    const sameNumber = await api(s, "/tax-return-notes", { returnType: "SALES", returnId: ret.id, number: "NR-MANUAL-1" });
    expect(sameNumber.status).toBe(400);

    const v = await api(s, `/tax-return-notes/${first.body.id}/void`, {});
    expect(v.status).toBe(201);
    expect(v.body.status).toBe("VOID");

    const again = await api(s, `/tax-return-notes/${first.body.id}/void`, {});
    expect(again.status).toBe(400);

    const retry = await api(s, "/tax-return-notes", { returnType: "SALES", returnId: ret.id, number: "NR-MANUAL-2" });
    expect(retry.status, JSON.stringify(retry.body)).toBe(201);
    expect(retry.body.number).toBe("NR-MANUAL-2");

    const listed = await api(s, "/tax-return-notes?status=VOID");
    expect(listed.body.data.length).toBe(1);
    expect(listed.body.data[0].id).toBe(first.body.id);
  });

  it("ekspor CSV nota retur memuat kolom dan baris", async () => {
    const s = await setup();
    const inv = await makeSalesInvoice(s);
    const ret = await makeSalesReturn(s, inv.id);
    const note = await api(s, "/tax-return-notes", { returnType: "SALES", returnId: ret.id, memo: "uji csv" });
    expect(note.status).toBe(201);
    const r = await fetch(base + "/api/v1/tax-return-notes.csv?direction=OUTPUT", {
      headers: { Authorization: `Bearer ${s.token}`, "X-Company-Id": s.companyId },
    });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type") || "").toContain("text/csv");
    const text = await r.text();
    const lines = text.trim().split("\n");
    expect(lines[0]).toContain("Nomor,Tanggal,Arah");
    expect(lines[0]).toContain("DPP,PPN");
    expect(lines.length).toBe(2);
    expect(lines[1]).toContain("NR-000001");
    expect(lines[1]).toContain("Retur Penjualan");
    expect(lines[1]).toContain("uji csv");
  });
});
