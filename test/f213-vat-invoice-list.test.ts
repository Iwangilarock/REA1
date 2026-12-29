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
  raw: (path: string) => Promise<Response>;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f213${randomUUID()}@example.com`, password: "secret123", companyName: "F213 Daftar PPN" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, { token, companyId, body, method: method ?? (body !== undefined ? "POST" : "GET") });
  const raw = (path: string) =>
    fetch(base + `/api/v1${path}`, { headers: { Authorization: `Bearer ${token}`, "X-Company-Id": companyId } });
  return { token, companyId, api, raw };
}

async function makeFaktur(
  s: Ctx,
  p: {
    date: string;
    direction: "OUT" | "IN";
    partnerName: string;
    taxInvoiceNo: string;
    dpp: string;
    ppn: string;
    ppnbm?: string;
    creditable?: boolean;
    partnerNpwp?: string;
    transactionCode?: string;
    description?: string;
  },
) {
  const r = await s.api("/tax-invoices", p);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; number: string };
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

describe("F213: Daftar PPN Keluaran & Masukan per faktur", () => {
  it("memfilter tipe, masa, rentang tanggal, status kredit; mengecualikan faktur VOID; menghitung total", async () => {
    const s = await setup();
    await makeFaktur(s, {
      date: "2026-01-10", direction: "OUT", partnerName: "PT Alpha", taxInvoiceNo: "010.000-26.00000001",
      dpp: "1000000", ppn: "110000", partnerNpwp: "012345678901234", transactionCode: "04", description: "Penjualan Alpha",
    });
    await makeFaktur(s, {
      date: "2026-01-15", direction: "IN", partnerName: "PT Supplier One", taxInvoiceNo: "010.000-26.00000002",
      dpp: "200000", ppn: "22000", creditable: true, partnerNpwp: "111111111111111", transactionCode: "01",
    });
    await makeFaktur(s, {
      date: "2026-01-20", direction: "IN", partnerName: "PT Supplier Two", taxInvoiceNo: "010.000-26.00000003",
      dpp: "300000", ppn: "33000", ppnbm: "10000", creditable: false, partnerNpwp: "222222222222222", transactionCode: "05",
    });
    const voided = await makeFaktur(s, {
      date: "2026-01-22", direction: "IN", partnerName: "PT Void", taxInvoiceNo: "010.000-26.00000004",
      dpp: "999999", ppn: "109999",
    });
    const v = await s.api(`/tax-invoices/${voided.id}/void`, {});
    expect(v.status, JSON.stringify(v.body)).toBe(201);
    await makeFaktur(s, {
      date: "2026-02-05", direction: "OUT", partnerName: "PT Beta", taxInvoiceNo: "010.000-26.00000005",
      dpp: "500000", ppn: "55000", transactionCode: "01",
    });

    const all = await s.api("/reports/vat-invoice-list");
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(all.body.count).toBe(4);
    expect(all.body.rows.map((r: any) => r.date)).toEqual([
      "2026-01-10", "2026-01-15", "2026-01-20", "2026-02-05",
    ]);
    expect(all.body.rows.map((r: any) => r.partnerName)).toEqual([
      "PT Alpha", "PT Supplier One", "PT Supplier Two", "PT Beta",
    ]);
    expect(all.body.rows[0]).toMatchObject({
      direction: "OUT", typeLabel: "Keluaran", date: "2026-01-10", taxInvoiceNo: "010.000-26.00000001",
      partnerNpwp: "012345678901234", transactionCode: "04", dpp: "1000000.0000", ppn: "110000.0000",
      creditable: true, creditableStatus: "DIKREDITKAN", description: "Penjualan Alpha",
    });
    expect(all.body.rows[2]).toMatchObject({ direction: "IN", typeLabel: "Masukan", creditable: false, creditableStatus: "TIDAK_DIKREDITKAN", ppnbm: "10000.0000" });
    expect(all.body.summary).toEqual({ count: 4, dpp: "2000000.0000", ppn: "220000.0000", ppnbm: "10000.0000" });
    expect(all.body.byDirection.output).toEqual({ count: 2, dpp: "1500000.0000", ppn: "165000.0000", ppnbm: "0.0000" });
    expect(all.body.byDirection.input).toEqual({ count: 2, dpp: "500000.0000", ppn: "55000.0000", ppnbm: "10000.0000" });

    // type=INPUT + month
    const inputJan = await s.api("/reports/vat-invoice-list?type=INPUT&month=2026-01");
    expect(inputJan.status, JSON.stringify(inputJan.body)).toBe(200);
    expect(inputJan.body.count).toBe(2);
    expect(inputJan.body.rows.every((r: any) => r.direction === "IN" && r.date.startsWith("2026-01"))).toBe(true);
    expect(inputJan.body.byDirection.output.count).toBe(0);

    // alias OUT → OUTPUT
    const outFeb = await s.api("/reports/vat-invoice-list?type=OUT&month=2026-02");
    expect(outFeb.body.count).toBe(1);
    expect(outFeb.body.rows[0].partnerName).toBe("PT Beta");

    // creditable filter
    const nonCred = await s.api("/reports/vat-invoice-list?creditable=NOT_CREDITED");
    expect(nonCred.body.count).toBe(1);
    expect(nonCred.body.rows[0].partnerName).toBe("PT Supplier Two");
    const credIn = await s.api("/reports/vat-invoice-list?type=INPUT&creditable=CREDITED");
    expect(credIn.body.count).toBe(1);
    expect(credIn.body.rows[0].partnerName).toBe("PT Supplier One");

    // rentang tanggal (from/to)
    const range = await s.api("/reports/vat-invoice-list?from=2026-01-16&to=2026-02-10");
    expect(range.body.count).toBe(2);
    expect(range.body.rows.map((r: any) => r.partnerName)).toEqual(["PT Supplier Two", "PT Beta"]);
    expect(range.body.filters).toMatchObject({ month: null, from: "2026-01-16", to: "2026-02-10" });

    // bulan kosong
    const empty = await s.api("/reports/vat-invoice-list?month=2030-01");
    expect(empty.body.count).toBe(0);
    expect(empty.body.summary).toEqual({ count: 0, dpp: "0.0000", ppn: "0.0000", ppnbm: "0.0000" });
  });

  it("validasi parameter tidak sah → 400", async () => {
    const s = await setup();
    for (const qs of [
      "type=SALAH",
      "month=2026-1",
      "month=xx",
      "from=2026/01/01",
      "to=01-02-2026",
      "from=2026-02-01&to=2026-01-01",
      "month=2026-01&from=2026-01-01",
      "creditable=YA",
    ]) {
      const r = await s.api(`/reports/vat-invoice-list?${qs}`);
      expect(r.status, `${qs}: ${JSON.stringify(r.body)}`).toBe(400);
    }
  });

  it("CSV: header, nama file, isi baris sesuai filter", async () => {
    const s = await setup();
    await makeFaktur(s, {
      date: "2026-01-10", direction: "OUT", partnerName: "PT Alpha", taxInvoiceNo: "010.000-26.00000001",
      dpp: "1000000", ppn: "110000", transactionCode: "04", description: "Penjualan, dengan koma",
    });
    await makeFaktur(s, {
      date: "2026-01-20", direction: "IN", partnerName: "PT Supplier Two", taxInvoiceNo: "010.000-26.00000003",
      dpp: "300000", ppn: "33000", ppnbm: "10000", creditable: false, partnerNpwp: "222222222222222", transactionCode: "05",
    });

    const res = await s.raw("/reports/vat-invoice-list.csv?type=INPUT&month=2026-01");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    expect(res.headers.get("content-disposition")).toContain('filename="daftar-ppn-masukan-2026-01.csv"');
    const lines = (await res.text()).trim().split("\r\n");
    expect(lines[0]).toBe("Tipe,Tanggal,No Internal,Nomor Faktur Pajak,NPWP Lawan,Nama Lawan,Kode Transaksi,DPP,PPN,PPNBM,Dapat Dikreditkan,Status Coretax,Keterangan");
    expect(lines.length).toBe(2);
    expect(lines[1]).toContain("Masukan,2026-01-20");
    expect(lines[1]).toContain("PT Supplier Two");
    expect(lines[1]).toContain("222222222222222,PT Supplier Two,05,300000.0000,33000.0000,10000.0000,Tidak");

    const allRes = await s.raw("/reports/vat-invoice-list.csv?from=2026-01-01&to=2026-01-31");
    expect(allRes.headers.get("content-disposition")).toContain('filename="daftar-ppn-semua-2026-01-01_2026-01-31.csv"');
    const allLines = (await allRes.text()).trim().split("\r\n");
    expect(allLines.length).toBe(3);
    expect(allLines[1]).toContain('"Penjualan, dengan koma"');
  });
});
