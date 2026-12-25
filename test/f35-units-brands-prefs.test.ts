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
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

interface Ctx { token: string; companyId: string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f35${randomUUID()}@example.com`, password: "secret123", companyName: "F35 Units Brands" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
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

describe("F35 satuan, merek, preferensi", () => {
  it("CRUD satuan: unik, ganti kode ikut item, hapus ditolak bila dipakai", async () => {
    const s = await setup();
    const created = await api(s, "/units", { code: "PCS", name: "Pieces", description: "Satuan lembar" });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.code).toBe("PCS");

    const dup = await api(s, "/units", { code: "PCS", name: "Lagi" });
    expect(dup.status).toBe(400);

    const item = await api(s, "/items", { code: "IT-1", name: "Barang", unit: "PCS", sellingPrice: 1000 });
    expect(item.status, JSON.stringify(item.body)).toBe(201);

    const used = await api(s, `/units/${created.body.id}`, undefined, "DELETE");
    expect(used.status).toBe(400);

    const renamed = await api(s, `/units/${created.body.id}`, { code: "PCE", name: "Pieces" }, "PATCH");
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect(renamed.body.code).toBe("PCE");
    const itemAfter = await api(s, `/items/${item.body.id}`);
    expect(itemAfter.body.unit).toBe("PCE");

    const list = await api(s, "/units");
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0].code).toBe("PCE");
  });

  it("CRUD merek + hapus merek dipakai ditolak, ganti nama ikut item", async () => {
    const s = await setup();
    const created = await api(s, "/brands", { name: "Danfoss", description: "Pompa" });
    expect(created.status, JSON.stringify(created.body)).toBe(201);

    const dup = await api(s, "/brands", { name: "Danfoss" });
    expect(dup.status).toBe(400);

    const item = await api(s, "/items", { code: "IT-B", name: "Pompa", unit: "PCS", brand: "Danfoss" });
    expect(item.status, JSON.stringify(item.body)).toBe(201);

    const used = await api(s, `/brands/${created.body.id}`, undefined, "DELETE");
    expect(used.status).toBe(400);

    const renamed = await api(s, `/brands/${created.body.id}`, { name: "Danfoss Group" }, "PATCH");
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    const itemAfter = await api(s, `/items/${item.body.id}`);
    expect(itemAfter.body.brand).toBe("Danfoss Group");

    const other = await api(s, "/brands", { name: "Rexroth" });
    expect(other.status).toBe(201);
    const del = await api(s, `/brands/${other.body.id}`, undefined, "DELETE");
    expect(del.status).toBe(200);
    const list = await api(s, "/brands");
    expect(list.body.data).toHaveLength(1);
  });

  it("preferensi: simpan field preferensi, validasi, dipakai default item", async () => {
    const s = await setup();
    const before = await api(s, "/settings");
    expect(before.status, JSON.stringify(before.body)).toBe(200);
    expect(before.body.defaultUnit).toBe("PCS");
    expect(before.body.defaultBrand).toBe("");
    expect(before.body.defaultPaymentTermDays).toBe(30);
    expect(before.body.negativeStockAllowed).toBe(true);
    expect(before.body.quantityDecimals).toBe(4);

    const badRate = await api(s, "/settings", { defaultPaymentTermDays: -1 }, "PUT");
    expect(badRate.status).toBe(400);
    const badDec = await api(s, "/settings", { quantityDecimals: 9 }, "PUT");
    expect(badDec.status).toBe(400);
    const badUnit = await api(s, "/settings", { defaultUnit: "  " }, "PUT");
    expect(badUnit.status).toBe(400);

    const saved = await api(s, "/settings", {
      defaultUnit: "UNIT",
      defaultBrand: "Rexroth",
      defaultPaymentTermDays: 45,
      negativeStockAllowed: false,
      quantityDecimals: 2,
    }, "PUT");
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.defaultUnit).toBe("UNIT");
    expect(saved.body.defaultBrand).toBe("Rexroth");
    expect(saved.body.defaultPaymentTermDays).toBe(45);
    expect(saved.body.negativeStockAllowed).toBe(false);
    expect(saved.body.quantityDecimals).toBe(2);

    const reload = await api(s, "/settings");
    expect(reload.body.defaultUnit).toBe("UNIT");
    expect(reload.body.defaultPaymentTermDays).toBe(45);

    const item = await api(s, "/items", { code: "IT-DEF", name: "Default Item" });
    expect(item.status, JSON.stringify(item.body)).toBe(201);
    expect(item.body.unit).toBe("UNIT");
    expect(item.body.brand).toBe("Rexroth");

    const explicit = await api(s, "/items", { code: "IT-EXP", name: "Explicit", unit: "KG", brand: "" });
    expect(explicit.status).toBe(201);
    expect(explicit.body.unit).toBe("KG");
    expect(explicit.body.brand).toBe("");
  });
});
