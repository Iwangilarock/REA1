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
let base = "";

async function call(path: string, opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.companyId) headers["X-Company-Id"] = opts.companyId;
  const method = opts.method ?? (opts.body ? "POST" : "GET");
  const res = await fetch(base + path, { method, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body };
}

interface Ctx { token: string; companyId: string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f66${randomUUID()}@example.com`, password: "secret123", companyName: "PPN 1111" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const ser = await call("/api/v1/tax-invoice-serials", {
    token, companyId, body: { prefix: "FP", year: 2026, startNo: 1, endNo: 100 },
  });
  expect(ser.status, JSON.stringify(ser.body)).toBe(201);
  return { token, companyId };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

async function raw(s: Ctx, path: string) {
  const res = await fetch(`${base}/api/v1${path}`, {
    headers: { Authorization: `Bearer ${s.token}`, "X-Company-Id": s.companyId },
  });
  return { status: res.status, text: await res.text(), disposition: res.headers.get("content-disposition") ?? "" };
}

function lines(text: string): string[] {
  return text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.length > 0);
}

function csvCols(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") { out.push(cur); cur = ""; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

async function seedAll(s: Ctx) {
  const rows = [
    { date: "2026-01-05", direction: "OUT", partnerName: "PT Lokal", partnerNpwp: "1111111111111111", transactionCode: "01", dpp: "1000000", ppn: "110000", ppnbm: "25000", description: "Penjualan lokal" },
    { date: "2026-01-06", direction: "OUT", partnerName: "Global Export", partnerNpwp: "2222222222222222", transactionCode: "06", dpp: "500000", ppn: "0", description: "Ekspor" },
    { date: "2026-01-07", direction: "OUT", partnerName: "BUMN Pemungut", partnerNpwp: "3333333333333333", transactionCode: "03", dpp: "400000", ppn: "44000", description: "Pemungut" },
    { date: "2026-01-08", direction: "OUT", partnerName: "Rumah Sakit", partnerNpwp: "4444444444444444", transactionCode: "07", dpp: "300000", ppn: "0", description: "Dibebaskan" },
    { date: "2026-01-09", direction: "IN", partnerName: "PT Supplier", partnerNpwp: "5555555555555555", dpp: "600000", ppn: "66000", description: "Pembelian" },
    { date: "2026-01-10", direction: "IN", partnerName: "PT Non Kredit", partnerNpwp: "6666666666666666", dpp: "200000", ppn: "22000", creditable: false, description: "Kendaraan" },
    { date: "2026-02-01", direction: "OUT", partnerName: "PT Bulan Lain", partnerNpwp: "7777777777777777", transactionCode: "01", dpp: "999000", ppn: "109890" },
  ];
  for (const row of rows) {
    const r = await api(s, "/tax-invoices", row);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
  }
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

describe("F66 SPT Masa PPN Formulir 1111", () => {
  it("classifies output/input invoices into 1111 induk and lampiran A1/A2/B1/B2", async () => {
    const s = await setup();
    await seedAll(s);
    const r = await api(s, "/reports/spt-ppn-1111?month=2026-01&priorCredit=10000&advancePaid=20000");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.form).toBe("1111");
    expect(r.body.month).toBe("2026-01");
    const i = r.body.induk;
    expect(i.ekspor).toEqual({ dpp: "500000.0000", ppn: "0.0000", ppnbm: "0.0000" });
    expect(i.dnDipungutSendiri).toEqual({ dpp: "1000000.0000", ppn: "110000.0000", ppnbm: "25000.0000" });
    expect(i.dipungutPemungut).toEqual({ dpp: "400000.0000", ppn: "44000.0000", ppnbm: "0.0000" });
    expect(i.dibebaskan).toEqual({ dpp: "300000.0000", ppn: "0.0000", ppnbm: "0.0000" });
    expect(i.totalDppKeluaran).toBe("2200000.0000");
    expect(i.totalPpnKeluaran).toBe("154000.0000");
    expect(i.totalPpnbmKeluaran).toBe("25000.0000");
    expect(i.pmDikreditkan).toEqual({ dpp: "600000.0000", ppn: "66000.0000", ppnbm: "0.0000" });
    expect(i.pmTidakDikreditkan).toEqual({ dpp: "200000.0000", ppn: "22000.0000", ppnbm: "0.0000" });
    expect(i.totalDppMasukan).toBe("800000.0000");
    expect(i.totalPpnMasukan).toBe("88000.0000");
    expect(i.kurangLebihBayar).toBe("88000.0000");
    expect(i.ppnDisetorDimuka).toBe("20000.0000");
    expect(i.kreditMasaSebelumnya).toBe("10000.0000");
    expect(i.payable).toBe("58000.0000");
    expect(i.overpayment).toBe("0.0000");
    expect(i.status).toBe("KURANG_BAYAR");
    expect(r.body.summary).toEqual({ a1: 3, a2: 1, b1: 1, b2: 1 });
    expect(r.body.lampiran.a1.map((x: any) => x.transaction_code)).toEqual(["01", "06", "07"]);
    expect(r.body.lampiran.a1[0].partner_npwp).toBe("1111111111111111");
    expect(r.body.lampiran.a2[0].partner_name).toBe("BUMN Pemungut");
    expect(r.body.lampiran.b1[0].partner_name).toBe("PT Supplier");
    expect(r.body.lampiran.b2[0].partner_name).toBe("PT Non Kredit");
  });

  it("exposes LEBIH_BAYAR when prior credit and advance exceed the tax due", async () => {
    const s = await setup();
    await api(s, "/tax-invoices", { date: "2026-01-05", direction: "OUT", partnerName: "PT Lokal", transactionCode: "01", dpp: "1000000", ppn: "110000" });
    await api(s, "/tax-invoices", { date: "2026-01-09", direction: "IN", partnerName: "PT Supplier", dpp: "2000000", ppn: "220000" });
    const r = await api(s, "/reports/spt-ppn-1111?month=2026-01&priorCredit=150000&advancePaid=10000");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.induk.kurangLebihBayar).toBe("-110000.0000");
    expect(r.body.induk.payable).toBe("-270000.0000");
    expect(r.body.induk.overpayment).toBe("270000.0000");
    expect(r.body.induk.status).toBe("LEBIH_BAYAR");
    const zero = await api(s, "/reports/spt-ppn-1111?month=2026-02");
    expect(zero.status).toBe(200);
    expect(zero.body.induk.status).toBe("NOL");
    expect(zero.body.induk.payable).toBe("0.0000");
  });

  it("rejects invalid month, negative credit/advance and non-boolean creditable", async () => {
    const s = await setup();
    expect((await api(s, "/reports/spt-ppn-1111")).status).toBe(400);
    expect((await api(s, "/reports/spt-ppn-1111?month=2026-1")).status).toBe(400);
    const neg = await api(s, "/reports/spt-ppn-1111?month=2026-01&priorCredit=-1");
    expect(neg.status).toBe(400);
    expect(neg.body.message).toContain("priorCredit must be non-negative");
    const negAdv = await api(s, "/reports/spt-ppn-1111?month=2026-01&advancePaid=-1");
    expect(negAdv.status).toBe(400);
    expect(negAdv.body.message).toContain("advancePaid must be non-negative");
    const badCred = await api(s, "/tax-invoices", {
      date: "2026-01-05", direction: "IN", partnerName: "X", dpp: "100", ppn: "11", creditable: "yes",
    });
    expect(badCred.status).toBe(400);
    expect(badCred.body.message).toContain("creditable must be a boolean");
  });

  it("exports induk CSV, lampiran CSVs and Coretax CSV", async () => {
    const s = await setup();
    await seedAll(s);
    const induk = await raw(s, "/reports/spt-ppn-1111/induk.csv?month=2026-01&priorCredit=10000&advancePaid=20000");
    expect(induk.status).toBe(200);
    expect(induk.disposition).toContain("spt-ppn-1111-induk-2026-01.csv");
    const il = lines(induk.text);
    expect(il[0]).toBe("Kode,Uraian,DPP,PPN,PPNBM");
    expect(il).toHaveLength(13);
    const total = csvCols(il.find((l) => l.startsWith("I.E,"))!);
    expect(total.slice(2)).toEqual(["2200000.0000", "154000.0000", "25000.0000"]);
    const due = csvCols(il.find((l) => l.startsWith("III.4,"))!);
    expect(due[3]).toBe("58000.0000");

    const a1 = await raw(s, "/reports/spt-ppn-1111/A1.csv?month=2026-01");
    expect(a1.status).toBe(200);
    expect(a1.disposition).toContain("spt-ppn-1111-a1-2026-01.csv");
    const a1l = lines(a1.text);
    expect(a1l[0]).toBe("No,Nomor Faktur,Tanggal,NPWP Pembeli,Nama Pembeli,Kode Transaksi,DPP,PPN,PPNBM,Keterangan");
    expect(a1l).toHaveLength(4);
    const first = csvCols(a1l[1]);
    expect(first[0]).toBe("1");
    expect(first[1]).toBe("FP-2026-00000001");
    expect(first[3]).toBe("1111111111111111");
    expect(first[4]).toBe("PT Lokal");
    expect(first[5]).toBe("01");
    expect(first[6]).toBe("1000000.0000");
    expect(first[7]).toBe("110000.0000");
    expect(first[8]).toBe("25000.0000");
    expect(first[9]).toBe("Penjualan lokal");

    const a2 = await raw(s, "/reports/spt-ppn-1111/a2.csv?month=2026-01");
    expect(a2.disposition).toContain("spt-ppn-1111-a2-2026-01.csv");
    const a2l = lines(a2.text);
    expect(a2l).toHaveLength(2);
    expect(csvCols(a2l[1])[3]).toBe("3333333333333333");

    const b1 = await raw(s, "/reports/spt-ppn-1111/b1.csv?month=2026-01");
    expect(b1.disposition).toContain("spt-ppn-1111-b1-2026-01.csv");
    expect(lines(b1.text)[0]).toBe("No,Nomor Faktur,Tanggal,NPWP Penjual,Nama Penjual,Kode Transaksi,DPP,PPN,PPNBM,Keterangan");
    expect(lines(b1.text)).toHaveLength(2);

    const b2 = await raw(s, "/reports/spt-ppn-1111/b2.csv?month=2026-01");
    expect(b2.disposition).toContain("spt-ppn-1111-b2-2026-01.csv");
    expect(csvCols(lines(b2.text)[1])[4]).toBe("PT Non Kredit");

    const ct = await raw(s, "/reports/spt-ppn-1111/A1/coretax.csv?month=2026-01");
    expect(ct.status).toBe(200);
    expect(ct.disposition).toContain("spt-ppn-1111-a1-coretax-2026-01.csv");
    const ctl = lines(ct.text);
    expect(ctl[0]).toBe("Kode Dokumen,Kode Transaksi,No. Dokumen,Tanggal,NPWP Lawan,Nama Lawan,DPP,PPN,Keterangan");
    const c1 = csvCols(ctl[1]);
    expect(c1[0]).toBe("Faktur Pajak");
    expect(c1[1]).toBe("01");
    expect(c1[2]).toBe("FP-2026-00000001");
    expect(c1[4]).toBe("1111111111111111");
    expect(c1[5]).toBe("PT Lokal");
    expect(c1[8]).toBe("Penjualan lokal");
    expect(ctl).toHaveLength(4);
    const ctb = await raw(s, "/reports/spt-ppn-1111/b2/coretax.csv?month=2026-01");
    expect(csvCols(lines(ctb.text)[1])[0]).toBe("Faktur Pajak Masukan");

    expect((await raw(s, "/reports/spt-ppn-1111/Z9.csv?month=2026-01")).status).toBe(400);
    expect((await raw(s, "/reports/spt-ppn-1111/induk.csv")).status).toBe(400);
  });

  it("excludes VOID tax invoices from the 1111 report", async () => {
    const s = await setup();
    await api(s, "/tax-invoices", { date: "2026-01-05", direction: "OUT", partnerName: "PT Lokal", transactionCode: "01", dpp: "1000000", ppn: "110000" });
    const voided = await api(s, "/tax-invoices", { date: "2026-01-06", direction: "OUT", partnerName: "PT Batal", transactionCode: "01", dpp: "500000", ppn: "55000" });
    expect(voided.status).toBe(201);
    const v = await api(s, `/tax-invoices/${voided.body.id}/void`, {}, "POST");
    expect(v.status, JSON.stringify(v.body)).toBeLessThan(300);
    const r = await api(s, "/reports/spt-ppn-1111?month=2026-01");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.induk.totalPpnKeluaran).toBe("110000.0000");
    expect(r.body.summary.a1).toBe(1);
  });
});
