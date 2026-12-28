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
    body: { email: `f111${randomUUID()}@example.com`, password: "secret123", companyName: "Kategori Co" },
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

async function cat(s: Ctx, body: Record<string, unknown>) {
  const r = await s.api("/categories", body);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as any;
}

async function contact(s: Ctx, body: Record<string, unknown>) {
  const r = await s.api("/contacts", body);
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

describe("F111 category hierarchy & default category", () => {
  it("creates sub category with parent name and rejects invalid parents", async () => {
    const s = await setup();
    const parent = await cat(s, { kind: "CUSTOMER", name: "Distributor" });
    expect(parent.parentId).toBeNull();
    expect(parent.parentName).toBeNull();
    expect(parent.isSubCategory).toBe(false);
    expect(parent.isDefault).toBe(false);

    const child = await cat(s, { kind: "CUSTOMER", name: "Distributor Besar", parentId: parent.id });
    expect(child.parentId).toBe(parent.id);
    expect(child.parentName).toBe("Distributor");
    expect(child.isSubCategory).toBe(true);

    const list = await s.api("/categories?kind=CUSTOMER");
    expect(list.status).toBe(200);
    const names = (list.body.data as any[]).map((c) => c.name).sort();
    expect(names).toEqual(["Distributor", "Distributor Besar"]);

    const subSub = await s.api("/categories", { kind: "CUSTOMER", name: "Sub Sub", parentId: child.id });
    expect(subSub.status).toBe(400);
    expect(subSub.body.message).toBe("Sub category cannot have sub category");

    const otherKind = await cat(s, { kind: "ITEM", name: "Spare Part" });
    const crossKind = await s.api("/categories", { kind: "CUSTOMER", name: "Salah", parentId: otherKind.id });
    expect(crossKind.status).toBe(400);
    expect(crossKind.body.message).toBe("Invalid parent category");

    const missing = await s.api("/categories", { kind: "CUSTOMER", name: "Hilang", parentId: randomUUID() });
    expect(missing.status).toBe(400);
    expect(missing.body.message).toBe("Invalid parent category");

    const self = await s.api(`/categories/${parent.id}`, { parentId: parent.id }, "PUT");
    expect(self.status).toBe(400);
    expect(self.body.message).toBe("Invalid parent category");

    const moveParent = await s.api(`/categories/${parent.id}`, { parentId: otherKind.id }, "PUT");
    expect(moveParent.status).toBe(400);
    expect(moveParent.body.message).toBe("Invalid parent category");

    const otherParent = await cat(s, { kind: "CUSTOMER", name: "Korporasi" });
    const hasChildren = await s.api(`/categories/${parent.id}`, { parentId: otherParent.id }, "PUT");
    expect(hasChildren.status).toBe(400);
    expect(hasChildren.body.message).toBe("Category has sub categories");
  });

  it("keeps exactly one default per kind and rejects default on sub category", async () => {
    const s = await setup();
    const a = await cat(s, { kind: "CUSTOMER", name: "Umum", isDefault: true });
    expect(a.isDefault).toBe(true);

    const b = await cat(s, { kind: "CUSTOMER", name: "VIP", isDefault: true });
    expect(b.isDefault).toBe(true);

    const list = await s.api("/categories?kind=CUSTOMER");
    const rows = list.body.data as any[];
    expect(rows.find((c) => c.id === a.id).isDefault).toBe(false);
    expect(rows.find((c) => c.id === b.id).isDefault).toBe(true);

    const itemDefault = await cat(s, { kind: "ITEM", name: "Umum Barang", isDefault: true });
    expect(itemDefault.isDefault).toBe(true);
    const custAfter = (await s.api("/categories?kind=CUSTOMER")).body.data as any[];
    expect(custAfter.find((c) => c.id === b.id).isDefault).toBe(true);

    const parent = await cat(s, { kind: "SUPPLIER", name: "Pabrik" });
    const subDefault = await s.api("/categories", {
      kind: "SUPPLIER",
      name: "Pabrik Lokal",
      parentId: parent.id,
      isDefault: true,
    });
    expect(subDefault.status).toBe(400);
    expect(subDefault.body.message).toBe("Sub category cannot be default");

    const child = await cat(s, { kind: "SUPPLIER", name: "Pabrik Lokal", parentId: parent.id });
    const childDefault = await s.api(`/categories/${child.id}`, { isDefault: true }, "PUT");
    expect(childDefault.status).toBe(400);
    expect(childDefault.body.message).toBe("Sub category cannot be default");

    const parentDefault = await s.api(`/categories/${parent.id}`, { isDefault: true }, "PUT");
    expect(parentDefault.status).toBe(200);
    expect(parentDefault.body.isDefault).toBe(true);

    const subOfParent = await s.api(`/categories/${child.id}`, { parentId: null }, "PUT");
    expect(subOfParent.status).toBe(200);
    expect(subOfParent.body.parentId).toBeNull();
    expect(subOfParent.body.isSubCategory).toBe(false);
  });

  it("applies default category to new contacts and items when category is omitted", async () => {
    const s = await setup();
    const defCust = await cat(s, { kind: "CUSTOMER", name: "Pelanggan Umum", isDefault: true });
    const defSup = await cat(s, { kind: "SUPPLIER", name: "Pemasok Umum", isDefault: true });
    const defItem = await cat(s, { kind: "ITEM", name: "Barang Umum", isDefault: true });
    const other = await cat(s, { kind: "CUSTOMER", name: "Pelanggan Khusus" });
    const otherItem = await cat(s, { kind: "ITEM", name: "Barang Khusus" });

    const c1 = await contact(s, { type: "CUSTOMER", code: `C-${randomUUID().slice(0, 6)}`, name: "Toko A" });
    expect(c1.categoryId).toBe(defCust.id);
    expect(c1.categoryName).toBe("Pelanggan Umum");

    const c2 = await contact(s, {
      type: "CUSTOMER",
      code: `C-${randomUUID().slice(0, 6)}`,
      name: "Toko B",
      categoryId: other.id,
    });
    expect(c2.categoryId).toBe(other.id);
    expect(c2.categoryName).toBe("Pelanggan Khusus");

    const sup = await contact(s, { type: "SUPPLIER", code: `S-${randomUUID().slice(0, 6)}`, name: "Gudang A" });
    expect(sup.categoryId).toBe(defSup.id);
    expect(sup.categoryName).toBe("Pemasok Umum");

    const it1 = await item(s);
    expect(it1.categoryId).toBe(defItem.id);
    expect(it1.categoryName).toBe("Barang Umum");

    const it2 = await item(s, { categoryId: otherItem.id });
    expect(it2.categoryId).toBe(otherItem.id);
    expect(it2.categoryName).toBe("Barang Khusus");

    // inactive default is ignored
    const off = await s.api(`/categories/${defItem.id}`, { isActive: false }, "PUT");
    expect(off.status).toBe(200);
    expect(off.body.isActive).toBe(false);
    expect(off.body.isDefault).toBe(true);
    const it3 = await item(s);
    expect(it3.categoryId).toBeNull();
  });

  it("preserves hierarchy and default flag on regular update", async () => {
    const s = await setup();
    const parent = await cat(s, { kind: "CUSTOMER", name: "Grup" });
    const child = await cat(s, { kind: "CUSTOMER", name: "Anak", parentId: parent.id });
    const upd = await s.api(`/categories/${child.id}`, { name: "Anak Baru", isActive: false }, "PUT");
    expect(upd.status).toBe(200);
    expect(upd.body.name).toBe("Anak Baru");
    expect(upd.body.isActive).toBe(false);
    expect(upd.body.parentId).toBe(parent.id);
    expect(upd.body.parentName).toBe("Grup");
  });
});
