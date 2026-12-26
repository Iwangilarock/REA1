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
  try {
    body = JSON.parse(text);
  } catch {
    /* non-json */
  }
  return { status: res.status, body, text };
}

interface Ctx {
  token: string;
  companyId: string;
  bankAccountId: string;
  warehouseId: string;
  acc: (code: string) => string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `p21${randomUUID()}@example.com`, password: "secret123", companyName: "PPh 21 Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const accounts = await call("/api/v1/accounts", { token, companyId });
  const list = accounts.body.data as { id: string; code: string }[];
  const acc = (code: string) => {
    const a = list.find((x) => x.code === code);
    if (!a) throw new Error(`account ${code} missing`);
    return a.id;
  };
  const banks = await call("/api/v1/bank-accounts", { token, companyId });
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!;
  const wh = await call("/api/v1/warehouses", { token, companyId, body: { name: "Gudang Utama" } });
  if (wh.status !== 201) throw new Error(`create warehouse failed: ${wh.status} ${wh.text}`);
  const warehouseId = (wh.body as { id: string }).id;
  return { token, companyId, bankAccountId: bank.id, warehouseId, acc };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, {
    token: s.token,
    companyId: s.companyId,
    body,
    method: method ?? (body !== undefined ? "POST" : "GET"),
  });
}

async function getJournal(s: Ctx, journalId: string) {
  const r = await api(s, `/journals/${journalId}`);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as { status: string; lines: { code: string; debit: string; credit: string }[] };
}

function lineMap(j: { lines: { code: string; debit: string; credit: string }[] }) {
  return Object.fromEntries(j.lines.map((l) => [l.code, l]));
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  (app as unknown as NestExpressApplication).useBodyParser("json", { limit: "10mb" });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0, "127.0.0.1");
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  if (app) await app.close();
});

describe("F54 e-Bupot 21/26 non-pegawai + Coretax XML + prefs + kategori aset pajak", () => {
  it("e-Bupot 21/26: create withheld/received, list, report, CSV, void", async () => {
    const s = await setup();

    // PPh 21 WITHHELD: honor jasa tenaga ahli 10.000.000 x 5% = 500.000
    const w = await api(s, "/pph21-withholdings", {
      date: "2026-01-15",
      taxKind: "PPH_21",
      type: "WITHHELD",
      counterpartName: "Budi Tenaga Ahli",
      counterpartTin: "3171000000000001",
      counterpartCountry: "IDN",
      taxObjectCode: "21-100-01",
      taxObject: "Imbalan jasa tenaga ahli",
      grossAmount: "10000000",
      deemed: "100",
      rate: "5",
      expenseAccountId: s.acc("6200"),
      bankAccountId: s.bankAccountId,
      note: "jasa januari",
    });
    expect(w.status, JSON.stringify(w.body)).toBe(201);
    expect(w.body.number).toMatch(/^BP21-\d{6}$/);
    expect(w.body.amount).toBe("500000.0000");
    expect(w.body.status).toBe("POSTED");
    const wj = lineMap(await getJournal(s, w.body.journalId));
    expect(wj["6200"].debit).toBe("10000000.0000");
    expect(wj["2200"].credit).toBe("500000.0000");
    expect(Object.values(wj).some((l) => l.credit === "9500000.0000")).toBe(true);

    // PPh 26 WITHHELD: deemed 50%, 1.000.000 x 50% x 20% = 100.000
    const f = await api(s, "/pph21-withholdings", {
      date: "2026-01-18",
      taxKind: "PPH_26",
      type: "WITHHELD",
      counterpartName: "John Foreign",
      counterpartTin: "",
      counterpartCountry: "USA",
      counterpartDob: "1980-05-01",
      counterpartPassport: "P1234567",
      taxObjectCode: "27-100-01",
      taxObject: "Jasa konsultasi",
      grossAmount: "1000000",
      deemed: "50",
      rate: "20",
      expenseAccountId: s.acc("6200"),
      bankAccountId: s.bankAccountId,
    });
    expect(f.status, JSON.stringify(f.body)).toBe(201);
    expect(f.body.number).toMatch(/^BP26-\d{6}$/);
    expect(f.body.amount).toBe("100000.0000");

    // RECEIVED PPh 21: default rate dari pengaturan (7%) → 2.000.000 x 7% = 140.000
    const setRate = await api(s, "/settings", { defaultPph21Rate: "7" }, "PUT");
    expect(setRate.status, JSON.stringify(setRate.body)).toBe(200);
    const r = await api(s, "/pph21-withholdings", {
      date: "2026-01-20",
      taxKind: "PPH_21",
      type: "RECEIVED",
      counterpartName: "PT Klien Penyetor",
      counterpartTin: "3171000000000009",
      taxObjectCode: "21-402-01",
      taxObject: "Imbalan jasa lainnya",
      grossAmount: "2000000",
      revenueAccountId: s.acc("4100"),
      bankAccountId: s.bankAccountId,
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.rate).toBe("7.0000");
    expect(r.body.amount).toBe("140000.0000");
    const rj = lineMap(await getJournal(s, r.body.journalId));
    expect(rj["4100"].credit).toBe("2000000.0000");
    expect(rj["1160"].debit).toBe("140000.0000");

    // list + filter
    const all = await api(s, "/pph21-withholdings");
    expect(all.status).toBe(200);
    expect(all.body.data.length).toBe(3);
    expect(all.body.total.grossAmount).toBe("13000000.0000");
    const only26 = await api(s, "/pph21-withholdings?kind=PPH_26");
    expect(only26.body.data.length).toBe(1);
    const onlyJan = await api(s, "/pph21-withholdings?month=2026-01&type=WITHHELD");
    expect(onlyJan.body.data.length).toBe(2);
    const wrongMonth = await api(s, "/pph21-withholdings?month=2026-13");
    expect(wrongMonth.status).toBe(400);

    // get
    const got = await api(s, `/pph21-withholdings/${w.body.id}`);
    expect(got.status).toBe(200);
    expect(got.body.counterpartName).toBe("Budi Tenaga Ahli");

    // SPT Masa report + CSV
    const rep = await api(s, "/reports/pph21-26-nonpegawai?month=2026-01");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.month).toBe("2026-01");
    expect(rep.body.totals.count).toBe(3);
    expect(rep.body.totals.pph21.count).toBe(2);
    expect(rep.body.totals.pph26.count).toBe(1);
    expect(rep.body.totals.grossAmount).toBe("13000000.0000");
    expect(rep.body.totals.amount).toBe("740000.0000");
    const csv = await call("/api/v1/reports/pph21-26-nonpegawai.csv?month=2026-01", { token: s.token, companyId: s.companyId });
    expect(csv.status).toBe(200);
    expect(csv.text.split("\n")[0]).toContain("PPh 21/26");
    expect(csv.text).toContain("Budi Tenaga Ahli");

    // void
    const v = await api(s, `/pph21-withholdings/${f.body.id}/void`, {});
    expect(v.status, JSON.stringify(v.body)).toBe(200);
    expect(v.body.status).toBe("VOID");

    // errors
    const bad = await api(s, "/pph21-withholdings", {
      date: "2026-01-15", type: "WITHHELD", counterpartName: "X", grossAmount: "1000",
      expenseAccountId: s.acc("6200"), bankAccountId: s.bankAccountId,
    });
    expect(bad.status).toBe(400);
    const unauth = await call("/api/v1/pph21-withholdings");
    expect(unauth.status).toBe(401);
  });

  it("Coretax XML: generate, list, download, mark uploaded, import, TIN mismatch", async () => {
    const s = await setup();
    const put = await api(s, "/settings", { npwp: "0123456789012345" }, "PUT");
    expect(put.status, JSON.stringify(put.body)).toBe(200);

    const w = await api(s, "/pph21-withholdings", {
      date: "2026-02-10", taxKind: "PPH_21", type: "WITHHELD",
      counterpartName: "Andi", counterpartTin: "3171000000000001",
      taxObjectCode: "21-100-01", taxObject: "Jasa", grossAmount: "1000000", rate: "5",
      expenseAccountId: s.acc("6200"), bankAccountId: s.bankAccountId,
    });
    expect(w.status, JSON.stringify(w.body)).toBe(201);

    const prev = await api(s, "/coretax-xml/preview?kind=BP21&month=2026-02");
    expect(prev.status, JSON.stringify(prev.body)).toBe(200);
    expect(prev.body.kind).toBe("BP21");
    expect(prev.body.month).toBe("2026-02");
    expect(prev.body.xml).toContain("<Bp21Bulk");
    expect(prev.body.xml).toContain("0123456789012345");
    expect(prev.body.recordCount).toBe(1);

    const gen = await api(s, "/coretax-xml/generate", { kind: "BP21", month: "2026-02" });
    expect(gen.status, JSON.stringify(gen.body)).toBe(201);
    expect(gen.body.filename).toBe("BP21_202602.xml");
    expect(gen.body.recordCount).toBe(1);
    expect(gen.body.id).toBeTruthy();

    const list = await api(s, "/coretax-xml?kind=BP21&month=2026-02");
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(1);
    expect(list.body.data[0].status).toBe("GENERATED");

    const dl = await call(`/api/v1/coretax-xml/${gen.body.id}/download`, { token: s.token, companyId: s.companyId });
    expect(dl.status).toBe(200);
    expect(dl.text).toContain("<Bp21Bulk");

    const up = await api(s, `/coretax-xml/${gen.body.id}/uploaded`, {});
    expect(up.status, JSON.stringify(up.body)).toBe(200);
    expect(up.body.status).toBe("IMPORTED");

    // import balik XML hasil generate → status IMPORTED
    const imp = await api(s, "/coretax-xml/import", { xml: gen.body.xml, filename: "upload-bp21.xml" });
    expect(imp.status, JSON.stringify(imp.body)).toBe(201);
    expect(imp.body.kind).toBe("BP21");
    expect(imp.body.month).toBe("2026-02");
    expect(imp.body.status).toBe("IMPORTED");
    expect(imp.body.recordCount).toBe(1);

    // TIN berbeda → 400
    const badTin = await api(s, "/coretax-xml/import", {
      xml: '<Bp21Bulk><TIN>9999999999999999</TIN><ListOfBp21/></Bp21Bulk>',
    });
    expect(badTin.status, JSON.stringify(badTin.body)).toBe(400);
    expect(String(badTin.body.message)).toMatch(/TIN/i);

    // payload >100kb (default express limit) harus lolos berkat body parser 10mb
    const big = `<Bp21Bulk><TIN>0123456789012345</TIN><ListOfBp21/>` + " ".repeat(300 * 1024) + `</Bp21Bulk>`;
    const bigRes = await api(s, "/coretax-xml/import", { xml: big, filename: "big-bp21.xml" });
    expect(bigRes.status, JSON.stringify(bigRes.body)).toBe(201);
    expect(bigRes.body.recordCount).toBe(0);

    // root tidak dikenal → 400, tanpa record → 400
    const badRoot = await api(s, "/coretax-xml/import", { xml: "<UnknownRoot/>" });
    expect(badRoot.status).toBe(400);
    const empty = await api(s, "/coretax-xml/generate", { kind: "BP26", month: "2026-02" });
    expect(empty.status).toBe(400);
  });

  it("Preferensi modul di Pengaturan + validasi", async () => {
    const s = await setup();
    const put = await api(s, "/settings", {
      defaultWarehouseId: s.warehouseId,
      defaultAssetLifeMonths: 48,
      defaultAssetMethod: "DDB",
      defaultPph21Rate: "2.5",
      defaultPph26Rate: "15",
    }, "PUT");
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const get = await api(s, "/settings");
    expect(get.body.defaultWarehouseId).toBe(s.warehouseId);
    expect(get.body.defaultAssetLifeMonths).toBe(48);
    expect(get.body.defaultAssetMethod).toBe("DDB");
    expect(get.body.defaultPph21Rate).toBe("2.5000");
    expect(get.body.defaultPph26Rate).toBe("15.0000");

    const badWh = await api(s, "/settings", { defaultWarehouseId: randomUUID() }, "PUT");
    expect(badWh.status).toBe(400);
    const badLife = await api(s, "/settings", { defaultAssetLifeMonths: 0 }, "PUT");
    expect(badLife.status).toBe(400);
    const badMethod = await api(s, "/settings", { defaultAssetMethod: "SYD" }, "PUT");
    expect(badMethod.status).toBe(400);
    const badRate = await api(s, "/settings", { defaultPph26Rate: "0" }, "PUT");
    expect(badRate.status).toBe(400);

    // Default rate PPh 26 dipakai saat rate tidak dikirim
    const w = await api(s, "/pph21-withholdings", {
      date: "2026-03-05", taxKind: "PPH_26", type: "WITHHELD",
      counterpartName: "Foreign Co", counterpartTin: "", taxObjectCode: "27-100-01",
      grossAmount: "2000000", expenseAccountId: s.acc("6200"), bankAccountId: s.bankAccountId,
    });
    expect(w.status, JSON.stringify(w.body)).toBe(201);
    expect(w.body.rate).toBe("15.0000");
    expect(w.body.amount).toBe("300000.0000");
  });

  it("Kategori aset tetap: field pajak khusus (create/list/patch/validasi)", async () => {
    const s = await setup();
    const create = await api(s, "/asset-categories", {
      name: "Mesin Produksi",
      assetType: "TANGIBLE",
      method: "SL",
      usefulLifeMonths: 60,
      taxAssetGroup: "Kelompok 2",
      taxUsefulLifeMonths: 96,
      taxMethod: "DDB",
    });
    expect(create.status, JSON.stringify(create.body)).toBe(201);
    expect(create.body.taxAssetGroup).toBe("Kelompok 2");
    expect(create.body.taxUsefulLifeMonths).toBe(96);
    expect(create.body.taxMethod).toBe("DDB");

    const list = await api(s, "/asset-categories");
    expect(list.status).toBe(200);
    expect(list.body.data[0].taxAssetGroup).toBe("Kelompok 2");

    const patched = await api(s, `/asset-categories/${create.body.id}`, {
      taxAssetGroup: "Kelompok 3",
      taxUsefulLifeMonths: 120,
      taxMethod: null,
    }, "PATCH");
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(patched.body.taxAssetGroup).toBe("Kelompok 3");
    expect(patched.body.taxUsefulLifeMonths).toBe(120);
    expect(patched.body.taxMethod).toBeNull();

    const badMethod = await api(s, "/asset-categories", {
      name: "X", assetType: "TANGIBLE", method: "SL", usefulLifeMonths: 12, taxMethod: "SYD",
    });
    expect(badMethod.status).toBe(400);
    const badLife = await api(s, "/asset-categories", {
      name: "X", assetType: "TANGIBLE", method: "SL", usefulLifeMonths: 12, taxUsefulLifeMonths: 0,
    });
    expect(badLife.status).toBe(400);
  });
});
