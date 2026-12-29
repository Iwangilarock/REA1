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
    body: { email: `f187-${seq}-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: `F187 ${seq}` },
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

describe("F187 Jurnal Aset Tetap", () => {
  it("daftar jurnal perolehan, penyesuaian, penyusutan, disposisi + filter + CSV", async () => {
    const s = await setup();
    const a = await api(s, "/fixed-assets", {
      name: "Genset Jurnal", acquisitionDate: "2025-12-01", cost: "12000000", usefulLifeMonths: 12, method: "SL",
    });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    const b = await api(s, "/fixed-assets", {
      name: "Truck Jurnal", acquisitionDate: "2026-01-10", cost: "5000000", usefulLifeMonths: 12, method: "SL",
    });
    expect(b.status, JSON.stringify(b.body)).toBe(201);

    const adj = await api(s, `/fixed-assets/${a.body.id}/adjustments`, {
      date: "2026-02-10", amount: "2000000", memo: "Upgrade mesin",
    });
    expect(adj.status, JSON.stringify(adj.body)).toBe(201);

    const d1 = await api(s, "/depreciation-runs", { date: "2026-01-31" });
    expect(d1.status, JSON.stringify(d1.body)).toBe(201);

    const disp = await api(s, `/fixed-assets/${b.body.id}/dispose`, { date: "2026-06-01", proceeds: "1000000" });
    expect(disp.status, JSON.stringify(disp.body)).toBe(201);

    const rep = await api(s, "/reports/fixed-asset-journal");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    const kinds = rep.body.rows.map((r: any) => r.kind);
    expect(kinds).toEqual(expect.arrayContaining(["PEROLEHAN", "PENYESUAIAN", "PENYUSUTAN", "DISPOSISI"]));
    expect(rep.body.totals.byKind.PENYUSUTAN).toBe(1);
    expect(rep.body.totals.byKind.DISPOSISI).toBe(1);

    const perolehan = rep.body.rows.find((r: any) => r.kind === "PEROLEHAN" && r.assets.some((x: any) => x.id === a.body.id));
    expect(perolehan).toBeTruthy();
    expect(perolehan.journalNumber).toBeTruthy();
    expect(Number(perolehan.debit)).toBe(12000000);
    expect(Number(perolehan.credit)).toBe(12000000);
    expect(perolehan.lines).toBe(2);

    const penyusutan = rep.body.rows.find((r: any) => r.kind === "PENYUSUTAN");
    expect(penyusutan.assetCount).toBeGreaterThanOrEqual(1);

    const penyesuaian = rep.body.rows.find((r: any) => r.kind === "PENYESUAIAN");
    expect(penyesuaian.assetNumber).toBe(a.body.number);
    expect(Number(penyesuaian.debit)).toBe(2000000);

    const disposisi = rep.body.rows.find((r: any) => r.kind === "DISPOSISI");
    expect(disposisi.assetNumber).toBe(b.body.number);

    // filter per aset: hanya jurnal aset A, tanpa disposisi Truck B
    const one = await api(s, `/reports/fixed-asset-journal?assetId=${a.body.id}`);
    expect(one.status, JSON.stringify(one.body)).toBe(200);
    expect(one.body.rows.length).toBeGreaterThan(0);
    expect(one.body.rows.every((r: any) => !r.assets.some((x: any) => x.id === b.body.id))).toBe(true);
    expect(one.body.rows.some((r: any) => r.kind === "DISPOSISI")).toBe(false);

    // rentang tanggal
    const range = await api(s, "/reports/fixed-asset-journal?from=2026-01-01&to=2026-01-31");
    expect(range.status, JSON.stringify(range.body)).toBe(200);
    expect(range.body.rows.every((r: any) => r.date >= "2026-01-01")).toBe(true);

    // error
    const bad = await api(s, "/reports/fixed-asset-journal?from=abc");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Invalid date");
    const rev = await api(s, "/reports/fixed-asset-journal?from=2026-02-01&to=2026-01-01");
    expect(rev.status).toBe(400);
    const nf = await api(s, "/reports/fixed-asset-journal?assetId=" + randomUUID());
    expect(nf.status).toBe(404);
    expect(nf.body.message).toBe("Fixed asset not found");

    // CSV
    const csv = await api(s, `/reports/export?report=fixed-asset-journal&from=2025-01-01&to=2026-12-31`);
    expect(csv.status).toBe(200);
    expect(csv.text).toContain("Nomor Jurnal,Tanggal,Jenis,Nomor Aset");
    expect(csv.text).toContain("PEROLEHAN");
    expect(csv.text).toContain("DISPOSISI");
    expect(csv.text).toContain("Jumlah");
  });

  it("perusahaan tanpa aset: laporan kosong", async () => {
    const s = await setup();
    const rep = await api(s, "/reports/fixed-asset-journal");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.rows).toEqual([]);
    expect(rep.body.totals.journals).toBe(0);
  });
});
