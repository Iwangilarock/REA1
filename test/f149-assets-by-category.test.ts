import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";

let app: INestApplication;
let base = "";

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
  try { body = JSON.parse(text); } catch { /* csv */ }
  return { status: res.status, body, text };
}

interface Ctx { token: string; companyId: string }
let seq = 0;

async function setup(): Promise<Ctx> {
  seq += 1;
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f149-${seq}-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: `F149 ${seq}` },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token, companyId: reg.body.company.id };
}

function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});

afterAll(async () => { await app?.close(); });

describe("F149 Aset Tetap per Kategori", () => {
  it("subtotal per kategori, penyusutan tahun berjalan, filter tahun, dan CSV", async () => {
    const s = await setup();
    const cat = await api(s, "/asset-categories", { name: "Mesin", usefulLifeMonths: 12, method: "SL" });
    expect(cat.status, JSON.stringify(cat.body)).toBe(201);

    const a = await api(s, "/fixed-assets", {
      name: "Genset A", acquisitionDate: "2025-12-01", cost: "12000000", categoryId: cat.body.id,
    });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    const b = await api(s, "/fixed-assets", {
      name: "Truck B", acquisitionDate: "2026-01-15", cost: "6000000", usefulLifeMonths: 12, method: "SL",
    });
    expect(b.status, JSON.stringify(b.body)).toBe(201);

    const d1 = await api(s, "/depreciation-runs", { date: "2025-12-31" });
    expect(d1.status, JSON.stringify(d1.body)).toBe(201);
    const d2 = await api(s, "/depreciation-runs", { date: "2026-01-31" });
    expect(d2.status, JSON.stringify(d2.body)).toBe(201);

    const rep = await api(s, "/reports/assets-by-category?year=2026");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.year).toBe(2026);
    expect(rep.body.rows.length).toBe(2);
    const mesin = rep.body.rows.find((x: any) => x.categoryName === "Mesin");
    const none = rep.body.rows.find((x: any) => x.categoryName === "Tanpa Kategori");
    expect(mesin).toMatchObject({ categoryId: cat.body.id, assetType: "TANGIBLE", assetCount: 1 });
    expect(Number(mesin.cost)).toBe(12000000);
    expect(Number(mesin.percent)).toBe(66.67);
    expect(Number(mesin.accumulatedDepreciation)).toBeGreaterThan(0);
    expect(Number(mesin.bookValue)).toBe(Number(mesin.cost) - Number(mesin.accumulatedDepreciation));
    // hanya run 2026-01-31 masuk penyusutan tahun berjalan
    expect(Number(mesin.yearDepreciation)).toBeGreaterThan(0);
    expect(Number(mesin.yearDepreciation)).toBeLessThan(Number(mesin.accumulatedDepreciation));
    expect(none).toMatchObject({ categoryId: null, assetCount: 1 });
    expect(Number(none.cost)).toBe(6000000);
    expect(rep.body.totals).toMatchObject({ assets: 2 });
    expect(Number(rep.body.totals.cost)).toBe(18000000);
    expect(Number(rep.body.totals.bookValue)).toBe(18000000 - Number(rep.body.totals.accumulatedDepreciation));

    // tahun 2025: tidak ada penyusutan aset B (belum dimiliki), tahun berjalan hanya run 2025
    const old = await api(s, "/reports/assets-by-category?year=2025");
    expect(old.status).toBe(200);
    const m25 = old.body.rows.find((x: any) => x.categoryName === "Mesin");
    expect(Number(m25.yearDepreciation)).toBeGreaterThan(0);
    expect(Number(m25.accumulatedDepreciation)).toBe(Number(m25.yearDepreciation));

    const bad = await api(s, "/reports/assets-by-category?year=abc");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Invalid year");

    const csv = await api(s, "/reports/export?report=assets-by-category&year=2026");
    expect(csv.status).toBe(200);
    expect(csv.text).toContain("Kategori,Tipe,Jumlah Aset,Harga Perolehan,Persen");
    expect(csv.text).toContain("Mesin");
    expect(csv.text).toContain("Tanpa Kategori");
    expect(csv.text).toContain("Jumlah");
  });
});
