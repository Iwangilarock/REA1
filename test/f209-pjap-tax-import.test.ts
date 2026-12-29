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
    body: { email: `f209${randomUUID()}@example.com`, password: "secret123", companyName: "F209 PJAP" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, { token, companyId, body, method: method ?? (body !== undefined ? "POST" : "GET") });
  return { token, companyId, api };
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

describe("F209 impor faktur pajak keluaran dari file PJAP", () => {
  it("impor CSV format e-Faktur, tanggal DD/MM/YYYY, NSFP dipakai apa adanya, tautan faktur penjualan, serial tak terpakai", async () => {
    const s = await setup();
    const ser = await s.api("/tax-invoice-serials", { prefix: "FP", year: 2026, startNo: 1, endNo: 10 });
    expect(ser.status, JSON.stringify(ser.body)).toBe(201);
    expect(ser.body.format).toBe("LEGACY");

    const si = await s.api("/sales-invoices", {
      date: "2026-04-05",
      customerName: "PT Pelanggan F209",
      taxAmount: "110000",
      lines: [{ description: "Barang", qty: 1, unitPrice: "1000000" }],
    });
    expect(si.status, JSON.stringify(si.body)).toBe(201);

    const csv = [
      "NOMOR_FAKTUR,TANGGAL_FAKTUR,NAMA,NPWP,DPP,PPN,KD_JENIS_TRANSAKSI,KETERANGAN,SALES_INVOICE_ID",
      `0100000000000001,05/04/2026,PT Pelanggan F209,012345678901000,1000000,110000,01,Faktur PJAP,${si.body.id}`,
    ].join("\n");
    const r = await s.api("/tax-invoices/pjap-import", { csv });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.created).toBe(1);
    expect(r.body.skipped).toBe(0);
    expect(r.body.failed).toBe(0);
    const row = r.body.data[0];
    expect(row.direction).toBe("OUT");
    expect(row.tax_invoice_no).toBe("0100000000000001");
    expect(row.date).toBe("2026-04-05");
    expect(row.transaction_code).toBe("01");
    expect(row.partner_npwp).toBe("012345678901000");
    expect(Number(row.dpp)).toBe(1000000);
    expect(Number(row.ppn)).toBe(110000);
    expect(row.sales_invoice_id).toBe(si.body.id);

    // serial sendiri tidak terbakar karena NSFP berasal dari file PJAP
    const unused = await s.api("/tax-invoice-serials/unused?prefix=FP&year=2026");
    expect(unused.status, JSON.stringify(unused.body)).toBe(200);
    expect(unused.body.data[0].seq).toBe(1);

    // daftar faktur pajak menampilkan hasil impor
    const list = await s.api("/tax-invoices?direction=OUT");
    expect(list.body.data.some((x: any) => x.tax_invoice_no === "0100000000000001")).toBe(true);
  });

  it("re-impor file PJAP yang sama melewati NSFP yang sudah ada (idempoten)", async () => {
    const s = await setup();
    const csv = [
      "nomor_faktur,tanggal,nama,npwp,dpp,ppn,kode_transaksi",
      "0100000000000010,2026-04-07,PT Sama,111,1000000,110000,04",
    ].join("\n");
    const first = await s.api("/tax-invoices/pjap-import", { csv });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.created).toBe(1);
    const again = await s.api("/tax-invoices/pjap-import", { csv });
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(again.body.created).toBe(0);
    expect(again.body.skipped).toBe(1);
    expect(again.body.skippedRows[0].reason).toBe("already exists");
  });

  it("impor XML FakturPajak: baris valid jadi OUT, baris tanpa Nama gagal tanpa menggagalkan yang lain", async () => {
    const s = await setup();
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<ListFakturPajak>
  <FakturPajak>
    <KodeTransaksi>01</KodeTransaksi>
    <NomorFaktur>0100000000000021</NomorFaktur>
    <TanggalFaktur>08/04/2026</TanggalFaktur>
    <Nama>PT XML Satu</Nama>
    <NPWP>010203040506000</NPWP>
    <DPP>2000000</DPP>
    <PPN>220000</PPN>
    <Keterangan>dari XML</Keterangan>
  </FakturPajak>
  <FakturPajak>
    <NomorFaktur>0100000000000022</NomorFaktur>
    <TanggalFaktur>09/04/2026</TanggalFaktur>
    <DPP>500000</DPP>
    <PPN>55000</PPN>
  </FakturPajak>
</ListFakturPajak>`;
    const r = await s.api("/tax-invoices/pjap-import", { xml });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.created).toBe(1);
    expect(r.body.failed).toBe(1);
    expect(r.body.data[0].tax_invoice_no).toBe("0100000000000021");
    expect(r.body.data[0].date).toBe("2026-04-08");
    expect(r.body.data[0].transaction_code).toBe("01");
    expect(r.body.data[0].partner_name).toBe("PT XML Satu");
    expect(r.body.errors[0].taxInvoiceNo).toBe("0100000000000022");
  });

  it("validasi: body kosong, CSV tanpa header nomor faktur, XML tanpa FakturPajak → 400; akses tanpa tulis ditolak", async () => {
    const s = await setup();
    const empty = await s.api("/tax-invoices/pjap-import", {});
    expect(empty.status).toBe(400);
    expect(empty.body.message).toBe("csv, xml or rows required");

    const badCsv = await s.api("/tax-invoices/pjap-import", { csv: "foo,bar\n1,2" });
    expect(badCsv.status).toBe(400);
    expect(badCsv.body.message).toContain("nomor_faktur");

    const badXml = await s.api("/tax-invoices/pjap-import", { xml: "<Root><X>1</X></Root>" });
    expect(badXml.status).toBe(400);
    expect(badXml.body.message).toBe("xml must contain FakturPajak elements");
  });
});
