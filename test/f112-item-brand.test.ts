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
    body: { email: `f112${randomUUID()}@example.com`, password: "secret123", companyName: "Merek Co" },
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

async function brand(s: Ctx, name: string) {
  const r = await s.api("/brands", { name });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as any;
}

async function item(s: Ctx, body: Record<string, unknown> = {}) {
  const r = await s.api("/items", {
    code: `IT-${randomUUID().slice(0, 8)}`,
    name: "Barang",
    unit: "PCS",
    sellingPrice: "10000",
    ...body,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as any;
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
  if (app) await app.close();
});

describe("F112: tautan master Barang ke master Merek", () => {
  it("membuat barang dengan brandId mengisi brand_id, brand, brandName", async () => {
    const s = await setup();
    const b = await brand(s, "Danfoss");
    const it = await item(s, { brandId: b.id });
    expect(it.brandId).toBe(b.id);
    expect(it.brand).toBe("Danfoss");
    expect(it.brandName).toBe("Danfoss");

    const got = await s.api(`/items/${it.id}`);
    expect(got.status, JSON.stringify(got.body)).toBe(200);
    expect(got.body.brandId).toBe(b.id);
    expect(got.body.brandName).toBe("Danfoss");
  });

  it("menolak brandId yang tidak ada / milik perusahaan lain", async () => {
    const s = await setup();
    const missing = await s.api("/items", {
      code: "IT-BAD",
      name: "Barang",
      unit: "PCS",
      sellingPrice: "1000",
      brandId: randomUUID(),
    });
    expect(missing.status).toBe(404);
    expect(missing.body.message).toBe("Brand not found");

    const other = await setup();
    const otherBrand = await brand(other, "Rexroth");
    const cross = await s.api("/items", {
      code: "IT-CROSS",
      name: "Barang",
      unit: "PCS",
      sellingPrice: "1000",
      brandId: otherBrand.id,
    });
    expect(cross.status).toBe(404);
    expect(cross.body.message).toBe("Brand not found");
  });

  it("teks merek yang cocok nama master otomatis ditautkan", async () => {
    const s = await setup();
    const b = await brand(s, "Yuken");
    const it = await item(s, { brand: "yuken" });
    expect(it.brandId).toBe(b.id);
    expect(it.brand).toBe("Yuken");

    const unknown = await item(s, { brand: "Merek Bebas" });
    expect(unknown.brandId).toBeNull();
    expect(unknown.brand).toBe("Merek Bebas");
    expect(unknown.brandName).toBe("Merek Bebas");
  });

  it("update brandId mengganti dan menghapus tautan", async () => {
    const s = await setup();
    const b1 = await brand(s, "Parker");
    const b2 = await brand(s, "Eaton");
    const it = await item(s, { brandId: b1.id });

    const upd = await s.api(`/items/${it.id}`, { brandId: b2.id }, "PATCH");
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body.brandId).toBe(b2.id);
    expect(upd.body.brand).toBe("Eaton");
    expect(upd.body.brandName).toBe("Eaton");

    const cleared = await s.api(`/items/${it.id}`, { brandId: null }, "PATCH");
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    expect(cleared.body.brandId).toBeNull();
    expect(cleared.body.brand).toBe("");
  });

  it("filter daftar barang per brandId", async () => {
    const s = await setup();
    const b = await brand(s, "Kawasaki");
    const yes = await item(s, { brandId: b.id });
    const no = await item(s);
    const res = await s.api(`/items?brandId=${b.id}`);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const ids = res.body.data.map((x: any) => x.id);
    expect(ids).toContain(yes.id);
    expect(ids).not.toContain(no.id);
  });

  it("rename merek ikut mengubah teks brand barang dan delete ditolak saat dipakai", async () => {
    const s = await setup();
    const b = await brand(s, "Vickers");
    const it = await item(s, { brandId: b.id });

    const del = await s.api(`/brands/${b.id}`, undefined, "DELETE");
    expect(del.status).toBe(400);
    expect(del.body.message).toBe("Brand is used by items");

    const ren = await s.api(`/brands/${b.id}`, { name: "Eaton Vickers" }, "PATCH");
    expect(ren.status, JSON.stringify(ren.body)).toBe(200);
    const got = await s.api(`/items/${it.id}`);
    expect(got.body.brand).toBe("Eaton Vickers");
    expect(got.body.brandId).toBe(b.id);
    expect(got.body.brandName).toBe("Eaton Vickers");
  });
});
