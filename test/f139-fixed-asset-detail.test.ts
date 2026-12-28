import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import type { NestExpressApplication } from "@nestjs/platform-express";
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
    body: { email: `f139-${seq}-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: `F139 ${seq}` },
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

describe("F139 Detail Aset Tetap (komponen biaya perolehan)", () => {
  it("komponen biaya, akumulasi, filter asOf, CSV", async () => {
    const s = await setup();
    const cat = await api(s, "/asset-categories", { name: "Mesin", usefulLifeMonths: 12, method: "SL" });
    expect(cat.status, JSON.stringify(cat.body)).toBe(201);

    const a = await api(s, "/fixed-assets", {
      name: "Genset A", acquisitionDate: "2026-01-15", cost: "12000000", categoryId: cat.body.id, location: "Pabrik 1",
    });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    const b = await api(s, "/fixed-assets", {
      name: "Truck B", acquisitionDate: "2026-03-01", cost: "6000000", usefulLifeMonths: 12, method: "SL",
    });
    expect(b.status, JSON.stringify(b.body)).toBe(201);

    const adj = await api(s, `/fixed-assets/${a.body.id}/adjustments`, { date: "2026-04-10", amount: "3000000", memo: "Upgrade" });
    expect(adj.status, JSON.stringify(adj.body)).toBe(201);

    const dep = await api(s, "/depreciation-runs", { date: "2026-01-31" });
    expect(dep.status, JSON.stringify(dep.body)).toBe(201);

    const rep = await api(s, "/reports/fixed-asset-detail");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.rows.length).toBe(2);
    const ga = rep.body.rows.find((x: any) => x.number === a.body.number);
    expect(Number(ga.initialCost)).toBe(12000000);
    expect(Number(ga.adjustmentTotal)).toBe(3000000);
    expect(Number(ga.totalCost)).toBe(15000000);
    expect(ga.components.length).toBe(2);
    expect(ga.acquisitionDate).toBe("2026-01-15");
    expect(ga.categoryName).toBe("Mesin");
    expect(Number(ga.accumulatedDepreciation)).toBeGreaterThan(0);
    expect(Number(ga.bookValue)).toBe(Number(ga.totalCost) - Number(ga.accumulatedDepreciation));
    const gb = rep.body.rows.find((x: any) => x.number === b.body.number);
    expect(Number(gb.initialCost)).toBe(6000000);
    expect(Number(gb.adjustmentTotal)).toBe(0);
    expect(rep.body.totals.assets).toBe(2);
    expect(Number(rep.body.totals.initialCost)).toBe(18000000);
    expect(Number(rep.body.totals.adjustmentTotal)).toBe(3000000);
    expect(Number(rep.body.totals.totalCost)).toBe(21000000);

    const early = await api(s, "/reports/fixed-asset-detail?asOf=2026-02-01");
    expect(early.status).toBe(200);
    expect(early.body.rows.length).toBe(1);
    expect(early.body.rows[0].name).toBe("Genset A");

    const bad = await api(s, "/reports/fixed-asset-detail?asOf=2026-13-99");
    expect(bad.status).toBe(400);

    const csv = await api(s, "/reports/export?report=fixed-asset-detail");
    expect(csv.status).toBe(200);
    expect(csv.text).toContain("Harga Perolehan,Penyesuaian Biaya,Total Biaya");
    expect(csv.text).toContain("Genset A");
    expect(csv.text).toContain("Jumlah");
  });
});
