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
    body: { email: `f121${randomUUID()}@example.com`, password: "secret123", companyName: "Atribut Barang Co" },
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

async function attr(s: Ctx, body: Record<string, unknown>) {
  const r = await s.api("/custom-attributes", body);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as any;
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

describe("F121 atribut tambahan pada master barang & jasa", () => {
  it("menyimpan, membaca, dan mengosongkan atribut barang", async () => {
    const s = await setup();
    const warna = await attr(s, { name: "Warna", fieldType: "TEXT", inputType: "DROPDOWN", options: ["Merah", "Biru"] });
    const berat = await attr(s, { name: "Berat", fieldType: "NUMBER" });

    const created = await s.api("/items", {
      code: "BRG-1", name: "Kain", unit: "M", sellingPrice: "1000",
      attributes: { [warna.id]: "Merah", [berat.id]: "2.5" },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.attributes.map((a: any) => `${a.name}=${a.value}`)).toEqual(["Warna=Merah", "Berat=2.5"]);

    const got = await s.api(`/items/${created.body.id}`);
    expect(got.status).toBe(200);
    expect(got.body.attributes.length).toBe(2);

    const list = await s.api("/items");
    const row = list.body.data.find((i: any) => i.id === created.body.id);
    expect(row.attributes.length).toBe(2);

    const upd = await s.api(`/items/${created.body.id}`, { attributes: { [warna.id]: "" } }, "PUT");
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body.attributes.map((a: any) => `${a.name}=${a.value}`)).toEqual(["Berat=2.5"]);

    const bad = await s.api(`/items/${created.body.id}`, { attributes: { [warna.id]: "Hijau" } }, "PUT");
    expect(bad.status).toBe(400);
  });

  it("menolak nilai untuk atribut nonaktif", async () => {
    const s = await setup();
    const catatan = await attr(s, { name: "Catatan", fieldType: "TEXT" });
    const off = await s.api(`/custom-attributes/${catatan.id}`, { isActive: false }, "PATCH");
    expect(off.status, JSON.stringify(off.body)).toBe(200);

    const r = await s.api("/items", {
      code: "BRG-2", name: "Barang", unit: "PCS", sellingPrice: "100",
      attributes: { [catatan.id]: "x" },
    });
    expect(r.status).toBe(400);
    expect(String(r.body.message ?? r.body.error ?? "")).toContain("inactive");
  });

  it("baris faktur penjualan mewarisi atribut barang, atribut baris menang", async () => {
    const s = await setup();
    const warna = await attr(s, { name: "Warna", fieldType: "TEXT", inputType: "DROPDOWN", options: ["Merah", "Biru"] });
    const item = await s.api("/items", {
      code: "BRG-3", name: "Kain", unit: "M", sellingPrice: "1000",
      attributes: { [warna.id]: "Merah" },
    });
    expect(item.status, JSON.stringify(item.body)).toBe(201);

    const inv = await s.api("/sales-invoices", {
      date: "2026-12-20", customerName: "PT Pelanggan",
      lines: [
        { description: "Kain A", qty: 1, unitPrice: 1000, itemId: item.body.id },
        { description: "Kain B", qty: 1, unitPrice: 1000, itemId: item.body.id, attributes: { [warna.id]: "Biru" } },
      ],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);

    const got = await s.api(`/sales-invoices/${inv.body.id}`);
    expect(got.status).toBe(200);
    const lines = [...got.body.lines].sort((a: any, b: any) => (a.description < b.description ? -1 : 1));
    const values = lines.map((l: any) =>
      (l.attributes || []).filter((a: any) => a.name === "Warna").map((a: any) => `${a.name}=${a.value}`).sort(),
    );
    expect(values).toEqual([["Warna=Merah"], ["Warna=Biru"]]);
  });
});
