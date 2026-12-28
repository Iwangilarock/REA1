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
  try {
    body = JSON.parse(text);
  } catch {
    /* non-json */
  }
  return { status: res.status, body };
}

interface Ctx {
  token: string;
  companyId: string;
  api: (path: string, body?: unknown, method?: string) => Promise<{ status: number; body: any }>;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f115${randomUUID()}@example.com`, password: "secret123", companyName: "FOB Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, {
      token,
      companyId,
      body,
      method: method ?? (body !== undefined ? "POST" : "GET"),
    });
  return { token, companyId, api };
}

beforeAll(async () => {
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0, "127.0.0.1");
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
}, 120000);

afterAll(async () => {
  if (app) await app.close();
});

describe("F115: master FOB terms dipakai di SO / Faktur Penjualan / Faktur Pembelian", () => {
  it("otomatis seed FOB Destination & FOB Shipping Point untuk perusahaan baru", async () => {
    const s = await setup();
    const res = await s.api("/fob-terms");
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const codes = (res.body.data as { code: string; name: string }[]).map((t) => t.code).sort();
    expect(codes).toEqual(["FOB_DESTINATION", "FOB_SHIPPING_POINT"]);
    expect(res.body.data.every((t: { isActive: boolean }) => t.isActive === true)).toBe(true);
  });

  it("membuat, mengubah, dan menonaktifkan FOB term", async () => {
    const s = await setup();
    const created = await s.api("/fob-terms", { code: "fob_jakarta", name: "FOB Jakarta", description: "Gudang Jakarta" });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.code).toBe("FOB_JAKARTA");
    expect(created.body.name).toBe("FOB Jakarta");

    const dup = await s.api("/fob-terms", { code: "FOB_JAKARTA", name: "Duplikat" });
    expect(dup.status).toBe(400);
    expect(dup.body.message).toBe("FOB code already exists");

    const updated = await s.api(`/fob-terms/${created.body.id}`, { name: "FOB Jakarta Pusat", isActive: false }, "PATCH");
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.body.name).toBe("FOB Jakarta Pusat");
    expect(updated.body.isActive).toBe(false);

    const bad = await s.api("/fob-terms", { code: "", name: "" });
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("code and name required");
  });

  it("sales order & faktur penjualan menyimpan fob_term_id dan mengembalikan nama FOB", async () => {
    const s = await setup();
    const list = await s.api("/fob-terms");
    const shippingPoint = (list.body.data as { id: string; code: string }[]).find((t) => t.code === "FOB_SHIPPING_POINT")!;

    const so = await s.api("/sales-orders", {
      date: "2026-04-01",
      customerName: "Pelanggan FOB",
      fobTermId: shippingPoint.id,
      lines: [{ description: "Barang A", qty: "1", unitPrice: "10000" }],
    });
    expect(so.status, JSON.stringify(so.body)).toBe(201);
    expect(so.body.fob).toBe("FOB_SHIPPING_POINT");
    expect(so.body.fobTermId).toBe(shippingPoint.id);
    expect(so.body.fobTermName).toBe("FOB Shipping Point");

    const soDetail = await s.api(`/sales-orders/${so.body.id}`);
    expect(soDetail.body.fob_term_name).toBe("FOB Shipping Point");

    const soList = await s.api("/sales-orders");
    expect((soList.body.data as { fob_term_name: string | null }[])[0].fob_term_name).toBe("FOB Shipping Point");

    const updated = await s.api(`/sales-orders/${so.body.id}`, { fobTermId: null }, "PATCH");
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    const afterClear = await s.api(`/sales-orders/${so.body.id}`);
    expect(afterClear.body.fob_term_id).toBeNull();
    expect(afterClear.body.fob).toBe("");

    const si = await s.api("/sales-invoices", {
      date: "2026-04-02",
      customerName: "Pelanggan FOB",
      fobTermId: shippingPoint.id,
      lines: [{ description: "Barang A", qty: "1", unitPrice: "12000" }],
    });
    expect(si.status, JSON.stringify(si.body)).toBe(201);
    expect(si.body.fob).toBe("FOB_SHIPPING_POINT");
    expect(si.body.fobTermId).toBe(shippingPoint.id);
    expect(si.body.fobTermName).toBe("FOB Shipping Point");

    const siDetail = await s.api(`/sales-invoices/${si.body.id}`);
    expect(siDetail.body.fob_term_name).toBe("FOB Shipping Point");
  });

  it("faktur pembelian menerima fobTermId dan tersimpan di daftar/detail", async () => {
    const s = await setup();
    const list = await s.api("/fob-terms");
    const destination = (list.body.data as { id: string; code: string }[]).find((t) => t.code === "FOB_DESTINATION")!;

    const pi = await s.api("/purchase-invoices", {
      date: "2026-04-03",
      supplierName: "Supplier FOB",
      fobTermId: destination.id,
      lines: [{ description: "Barang B", qty: "2", unitPrice: "5000" }],
    });
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);
    expect(pi.body.fob).toBe("FOB_DESTINATION");
    expect(pi.body.fobTermId).toBe(destination.id);
    expect(pi.body.fobTermName).toBe("FOB Destination");

    const detail = await s.api(`/purchase-invoices/${pi.body.id}`);
    expect(detail.status, JSON.stringify(detail.body)).toBe(200);
    expect(detail.body.fob_term_name).toBe("FOB Destination");

    const listRes = await s.api("/purchase-invoices");
    expect((listRes.body.data as { fob_term_name: string | null }[])[0].fob_term_name).toBe("FOB Destination");
  });

  it("menolak fobTermId yang tidak ada", async () => {
    const s = await setup();
    const so = await s.api("/sales-orders", {
      date: "2026-04-04",
      customerName: "Pelanggan X",
      fobTermId: randomUUID(),
      lines: [{ description: "Barang A", qty: "1", unitPrice: "1000" }],
    });
    expect(so.status).toBe(404);
    expect(so.body.message).toBe("FOB term not found");
  });
});
