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
    body: { email: `f150-${seq}-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: `F150 ${seq}` },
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

describe("F150 Histori Perubahan Aset Tetap", () => {
  it("menggabungkan perolehan, penyusutan, penyesuaian, pindah, disposisi + filter + CSV", async () => {
    const s = await setup();
    const cat = await api(s, "/asset-categories", { name: "Mesin", usefulLifeMonths: 12, method: "SL" });
    expect(cat.status, JSON.stringify(cat.body)).toBe(201);

    const a = await api(s, "/fixed-assets", {
      name: "Genset A", acquisitionDate: "2025-12-01", cost: "12000000", categoryId: cat.body.id,
    });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    const b = await api(s, "/fixed-assets", {
      name: "Truck B", acquisitionDate: "2026-01-10", cost: "5000000", usefulLifeMonths: 12, method: "SL",
    });
    expect(b.status, JSON.stringify(b.body)).toBe(201);

    const adj = await api(s, `/fixed-assets/${a.body.id}/adjustments`, {
      date: "2026-02-10", amount: "2000000", memo: "Upgrade mesin",
    });
    expect(adj.status, JSON.stringify(adj.body)).toBe(201);

    const mov = await api(s, `/fixed-assets/${a.body.id}/move`, {
      date: "2026-03-01", toLocation: "Pabrik 2", memo: "Relokasi",
    });
    expect(mov.status, JSON.stringify(mov.body)).toBe(201);

    const d1 = await api(s, "/depreciation-runs", { date: "2026-01-31" });
    expect(d1.status, JSON.stringify(d1.body)).toBe(201);

    const disp = await api(s, `/fixed-assets/${b.body.id}/dispose`, { date: "2026-06-01", proceeds: "1000000" });
    expect(disp.status, JSON.stringify(disp.body)).toBe(201);

    const rep = await api(s, "/reports/fixed-asset-changes?assetId=" + a.body.id);
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    const types = rep.body.rows.map((r: any) => r.type);
    expect(types).toContain("PEROLEHAN");
    expect(types).toContain("PENYUSUTAN");
    expect(types).toContain("PENYESUAIAN");
    expect(types).toContain("PINDAH");
    expect(types.filter((t: string) => t === "PINDAH").length).toBeGreaterThan(0);
    const perolehan = rep.body.rows.find((r: any) => r.type === "PEROLEHAN");
    expect(Number(perolehan.amount)).toBe(12000000);
    const penyesuaian = rep.body.rows.find((r: any) => r.type === "PENYESUAIAN");
    expect(Number(penyesuaian.amount)).toBe(2000000);
    expect(penyesuaian.description).toBe("Upgrade mesin");
    const dep = rep.body.rows.find((r: any) => r.type === "PENYUSUTAN");
    expect(Number(dep.amount)).toBeLessThan(0);
    // nilai buku berjalan: perolehan + penyesuaian - penyusutan
    const last = rep.body.rows[rep.body.rows.length - 1];
    const depTotal = rep.body.rows.filter((r: any) => r.type === "PENYUSUTAN").reduce((t: number, r: any) => t + Number(r.amount), 0);
    expect(Number(last.bookValue)).toBe(14000000 + depTotal);
    expect(rep.body.byAsset.length).toBe(1);
    expect(Number(rep.body.byAsset[0].adjustments)).toBe(2000000);
    expect(Number(rep.body.byAsset[0].closingBookValue)).toBe(14000000 + depTotal);

    // rentang 2026-01-01..2026-01-31 hanya penyusutan, opening = harga perolehan 2025
    const range = await api(s, `/reports/fixed-asset-changes?assetId=${a.body.id}&from=2026-01-01&to=2026-01-31`);
    expect(range.status, JSON.stringify(range.body)).toBe(200);
    expect(range.body.rows.length).toBe(1);
    expect(range.body.rows[0].type).toBe("PENYUSUTAN");
    expect(Number(range.body.byAsset[0].openingBookValue)).toBe(12000000);

    // tanpa filter asset: disposisi Truck B menutup nilai buku ke 0
    const all = await api(s, "/reports/fixed-asset-changes");
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    const dispRow = all.body.rows.find((r: any) => r.type === "DISPOSISI");
    expect(dispRow).toBeTruthy();
    expect(Number(dispRow.bookValue)).toBe(0);
    expect(Number(dispRow.amount)).toBeLessThan(0);
    expect(all.body.byAsset.length).toBe(2);

    // error
    const bad = await api(s, "/reports/fixed-asset-changes?from=abc");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Invalid date");
    const rev = await api(s, "/reports/fixed-asset-changes?from=2026-02-01&to=2026-01-01");
    expect(rev.status).toBe(400);
    expect(rev.body.message).toBe("from must be <= to");
    const nf = await api(s, "/reports/fixed-asset-changes?assetId=" + randomUUID());
    expect(nf.status).toBe(404);
    expect(nf.body.message).toBe("Fixed asset not found");

    // CSV
    const csv = await api(s, `/reports/export?report=fixed-asset-changes&from=2026-01-01&to=2026-12-31`);
    expect(csv.status).toBe(200);
    expect(csv.text).toContain("Nomor Aset,Nama Aset,Kategori,Tanggal,Jenis,Keterangan,Nilai,Nilai Buku");
    expect(csv.text).toContain("PEROLEHAN");
    expect(csv.text).toContain("DISPOSISI");
    expect(csv.text).toContain("Jumlah");
  });
});
