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
  const method = opts.method ?? (opts.body !== undefined ? "POST" : "GET");
  const res = await fetch(base + path, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body };
}

interface Ctx { token: string; companyId: string }
let ctxSeq = 0;

async function setup(): Promise<Ctx> {
  ctxSeq += 1;
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f61-${ctxSeq}-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: `Pajak Aset F61 ${ctxSeq}` },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token, companyId: reg.body.company.id };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

function err(res: { body: any }) {
  return res.body?.message ?? res.body?.error?.message;
}

function csvCols(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        q = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      q = true;
    } else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

async function createCategory(s: Ctx, body: Record<string, unknown>) {
  const r = await api(s, "/asset-categories", {
    assetType: "TANGIBLE",
    method: "SL",
    ...body,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; name: string };
}

async function createAsset(s: Ctx, body: Record<string, unknown>) {
  const r = await api(s, "/fixed-assets", body);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string };
}

beforeAll(async () => {
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});

afterAll(async () => { await app?.close(); });

describe("F61 pajak aset tetap & penyusutan fiskal", () => {
  it("laporan fiskal SL dari kelompok kategori, komersial dari run terposting, roll-forward antar tahun", async () => {
    const s = await setup();
    const cat = await createCategory(s, {
      name: "Mesin",
      usefulLifeMonths: 24,
      taxAssetGroup: "Kelompok 2",
    });

    const a = await createAsset(s, {
      name: "Mesin Bubut",
      acquisitionDate: "2026-01-15",
      cost: "24000000",
      salvageValue: "0",
      categoryId: cat.id,
    });
    const b = await createAsset(s, {
      name: "Kompresor Lama",
      acquisitionDate: "2025-07-10",
      cost: "12000000",
      salvageValue: "0",
      categoryId: cat.id,
    });

    // Komersial: 24 bulan SL, 24.000.000 / 24 = 1.000.000
    const run = await api(s, "/depreciation-runs", { date: "2026-01-31" });
    expect(run.status, JSON.stringify(run.body)).toBe(201);
    const aLine = (run.body.lines as { asset_id: string; amount: string }[]).find((l) => l.asset_id === a.id);
    expect(aLine?.amount).toBe("1000000.0000");

    const rep = await api(s, "/reports/fiscal-depreciation?year=2026");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.year).toBe(2026);
    expect(rep.body.startDate).toBe("2026-01-01");
    expect(rep.body.endDate).toBe("2026-12-31");
    expect(rep.body.rows.length).toBe(2);

    const rowA = rep.body.rows.find((r: any) => r.assetId === a.id);
    expect(rowA.taxAssetGroup).toBe("KELOMPOK_2");
    expect(rowA.taxAssetGroupLabel).toBe("Kelompok 2 (bukan bangunan)");
    expect(rowA.taxMethod).toBe("SL");
    expect(rowA.taxLifeMonths).toBe(96);
    expect(rowA.taxRatePercent).toBe(12.5);
    expect(rowA.categoryName).toBe("Mesin");
    expect(rowA.commercialOpening).toBe("0.0000");
    expect(rowA.commercialDepreciation).toBe("1000000.0000");
    expect(rowA.commercialClosing).toBe("1000000.0000");
    expect(rowA.commercialBookValue).toBe("23000000.0000");
    // Fiskal Kelompok 2 = 96 bulan: 24.000.000 / 96 = 250.000/bln x 12
    expect(rowA.fiscalOpening).toBe("0.0000");
    expect(rowA.fiscalDepreciation).toBe("3000000.0000");
    expect(rowA.fiscalClosing).toBe("3000000.0000");
    expect(rowA.fiscalBookValue).toBe("21000000.0000");
    expect(rowA.difference).toBe("-2000000.0000");

    const rowB = rep.body.rows.find((r: any) => r.assetId === b.id);
    // 12.000.000 / 96 = 125.000/bln; 2025 Jul-Des = 750.000; 2026 = 1.500.000; closing 2.250.000
    expect(rowB.fiscalOpening).toBe("750000.0000");
    expect(rowB.fiscalDepreciation).toBe("1500000.0000");
    expect(rowB.fiscalClosing).toBe("2250000.0000");
    // Komersial aset B: 12.000.000 / 24 = 500.000/bln, akumulasi 7 bulan (Jul 2025-Jan 2026) = 3.500.000
    expect(rowB.commercialDepreciation).toBe("3500000.0000");

    expect(rep.body.totals.assetCount).toBe(2);
    expect(rep.body.totals.cost).toBe("36000000.0000");
    expect(rep.body.totals.commercialDepreciation).toBe("4500000.0000");
    expect(rep.body.totals.fiscalDepreciation).toBe("4500000.0000");
    expect(rep.body.totals.difference).toBe("0.0000");
    expect(rep.body.totals.fiscalClosing).toBe("5250000.0000");
    expect(rep.body.totals.fiscalBookValue).toBe("30750000.0000");
    expect(rep.body.byGroup.length).toBe(1);
    expect(rep.body.byGroup[0].group).toBe("KELOMPOK_2");
    expect(rep.body.byGroup[0].assetCount).toBe(2);
    expect(rep.body.byGroup[0].cost).toBe("36000000.0000");
    expect(rep.body.byGroup[0].fiscalDepreciation).toBe("4500000.0000");
    expect(rep.body.byGroup[0].fiscalClosing).toBe("5250000.0000");

    // Tahun 2025: hanya aset B (akuisisi sebelum 2026), 6 bulan = 750.000
    const rep2025 = await api(s, "/reports/fiscal-depreciation?year=2025");
    expect(rep2025.status).toBe(200);
    expect(rep2025.body.rows.length).toBe(1);
    expect(rep2025.body.rows[0].assetId).toBe(b.id);
    expect(rep2025.body.rows[0].fiscalOpening).toBe("0.0000");
    expect(rep2025.body.rows[0].fiscalDepreciation).toBe("750000.0000");
    expect(rep2025.body.rows[0].fiscalClosing).toBe("750000.0000");
  });

  it("metode DDB, bangunan, fallback tanpa kelompok, pelepasan aset, daftar kelompok, validasi tahun", async () => {
    const s = await setup();

    const groups = await api(s, "/asset-tax-groups");
    expect(groups.status).toBe(200);
    expect(groups.body.data.length).toBe(6);
    const k2 = (groups.body.data as any[]).find((g) => g.code === "KELOMPOK_2");
    expect(k2.lifeMonths).toBe(96);
    expect(k2.slRate).toBe(12.5);
    expect(k2.ddbRate).toBe(25);
    const bd = (groups.body.data as any[]).find((g) => g.code === "BANGUNAN_PERMANEN");
    expect(bd.lifeMonths).toBe(240);
    expect(bd.slRate).toBe(5);

    const catDdb = await createCategory(s, {
      name: "Kendaraan",
      usefulLifeMonths: 24,
      method: "DDB",
      taxAssetGroup: "Kelompok 2",
      taxUsefulLifeMonths: 12,
      taxMethod: "DDB",
    });
    const catGedung = await createCategory(s, {
      name: "Gedung",
      usefulLifeMonths: 240,
      taxAssetGroup: "Bangunan Permanen",
    });
    const catLain = await createCategory(s, {
      name: "Lain-lain",
      usefulLifeMonths: 12,
    });

    const ddb = await createAsset(s, {
      name: "Mobil Operasional",
      acquisitionDate: "2026-10-01",
      cost: "12000000",
      categoryId: catDdb.id,
    });
    const gedung = await createAsset(s, {
      name: "Pabrik",
      acquisitionDate: "2026-01-01",
      cost: "120000000",
      categoryId: catGedung.id,
    });
    const lain = await createAsset(s, {
      name: "Alat Kecil",
      acquisitionDate: "2026-01-01",
      cost: "1200000",
      categoryId: catLain.id,
    });
    const dijual = await createAsset(s, {
      name: "Mesin Dijual",
      acquisitionDate: "2026-01-01",
      cost: "1200000",
      categoryId: catLain.id,
    });
    const sale = await api(s, `/fixed-assets/${dijual.id}/dispose`, { date: "2026-03-10", proceeds: "0" });
    expect(sale.status, JSON.stringify(sale.body)).toBe(201);

    const rep = await api(s, "/reports/fiscal-depreciation?year=2026");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.rows.length).toBe(4);

    const rowDdb = rep.body.rows.find((r: any) => r.assetId === ddb.id);
    expect(rowDdb.taxMethod).toBe("DDB");
    expect(rowDdb.taxLifeMonths).toBe(12);
    expect(rowDdb.taxRatePercent).toBe(25);
    // DDB 12 bln, 3 bulan (Okt-Des): 2.000.000 + 1.666.666,6666 + 1.388.888,8889
    expect(rowDdb.fiscalDepreciation).toBe("5055555.5555");
    expect(rowDdb.fiscalClosing).toBe("5055555.5555");

    const rowGedung = rep.body.rows.find((r: any) => r.assetId === gedung.id);
    expect(rowGedung.taxAssetGroup).toBe("BANGUNAN_PERMANEN");
    expect(rowGedung.taxAssetGroupLabel).toBe("Bangunan Permanen");
    expect(rowGedung.taxLifeMonths).toBe(240);
    expect(rowGedung.taxRatePercent).toBe(5);
    expect(rowGedung.fiscalDepreciation).toBe("6000000.0000");

    const rowLain = rep.body.rows.find((r: any) => r.assetId === lain.id);
    expect(rowLain.taxAssetGroup).toBe("");
    expect(rowLain.taxAssetGroupLabel).toBe("Tanpa Kelompok Pajak");
    expect(rowLain.taxLifeMonths).toBe(12);
    expect(rowLain.taxRatePercent).toBe(100);
    expect(rowLain.fiscalDepreciation).toBe("1200000.0000");

    // Pelepasan Maret 2026: penyusutan fiskal berhenti di bulan pelepasan (3 bulan)
    const rowJual = rep.body.rows.find((r: any) => r.assetId === dijual.id);
    expect(rowJual.status).toBe("DISPOSED");
    expect(rowJual.fiscalDepreciation).toBe("300000.0000");
    expect(rowJual.fiscalClosing).toBe("300000.0000");

    // Tahun 2027: aset yang dilepas 2026 tidak muncul lagi
    const rep2027 = await api(s, "/reports/fiscal-depreciation?year=2027");
    expect(rep2027.status).toBe(200);
    expect(rep2027.body.rows.find((r: any) => r.assetId === dijual.id)).toBeUndefined();
    expect(rep2027.body.rows.length).toBe(3);

    // Validasi tahun
    for (const q of ["?year=abc", "?year=26", "", "?year=1999"]) {
      const bad = await api(s, `/reports/fiscal-depreciation${q}`);
      expect(bad.status, q).toBe(400);
      expect(err(bad)).toBe("year must be YYYY");
    }
    const badCsv = await api(s, "/reports/fiscal-depreciation.csv?year=abc");
    expect(badCsv.status).toBe(400);
  });

  it("CSV laporan penyusutan fiskal: header 15 kolom, baris data, baris jumlah", async () => {
    const s = await setup();
    const cat = await createCategory(s, {
      name: "Mesin Las",
      usefulLifeMonths: 48,
      taxAssetGroup: "Kelompok 1",
    });
    const a = await createAsset(s, {
      name: "Mesin Las",
      acquisitionDate: "2026-01-05",
      cost: "48000000",
      categoryId: cat.id,
    });

    const res = await fetch(`${base}/api/v1/reports/fiscal-depreciation.csv?year=2026`, {
      headers: { Authorization: `Bearer ${s.token}`, "X-Company-Id": s.companyId },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(res.headers.get("content-disposition")).toContain('filename="fiscal-depreciation-2026.csv"');
    const lines = (await res.text()).trim().split(/\r?\n/);
    expect(lines.length).toBe(3);

    const header = csvCols(lines[0]);
    expect(header.length).toBe(15);
    expect(header[0]).toBe("No");
    expect(header[3]).toBe("Kelompok Pajak");
    expect(header[10]).toBe("Penyusutan Fiskal");
    expect(header[11]).toBe("Selisih");
    expect(header[14]).toBe("Nilai Buku Fiskal");

    const data = csvCols(lines[1]);
    expect(data.length).toBe(15);
    expect(data[0]).toBe(a.number);
    expect(data[1]).toBe("Mesin Las");
    expect(data[2]).toBe("Mesin Las");
    expect(data[3]).toBe("Kelompok 1 (bukan bangunan)");
    expect(data[4]).toBe("SL");
    expect(data[5]).toBe("48");
    expect(data[6]).toBe("25");
    expect(data[7]).toBe("05/01/2026");
    expect(data[8]).toBe("48000000");
    expect(data[9]).toBe("0");
    expect(data[10]).toBe("12000000");
    expect(data[11]).toBe("-12000000");
    expect(data[12]).toBe("0");
    expect(data[13]).toBe("12000000");
    expect(data[14]).toBe("36000000");

    const total = csvCols(lines[2]);
    expect(total.length).toBe(15);
    expect(total[1]).toBe("Jumlah");
    expect(total[8]).toBe("48000000");
    expect(total[10]).toBe("12000000");
    expect(total[11]).toBe("-12000000");
    expect(total[14]).toBe("36000000");
  });
});
