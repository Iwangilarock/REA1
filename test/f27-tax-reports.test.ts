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
  const res = await fetch(base + path, {
    method,
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body };
}

interface Ctx { token: string; companyId: string; bankId: string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f27${randomUUID()}@example.com`, password: "secret123", companyName: "Pajak F27" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const banks = await call("/api/v1/bank-accounts", { token, companyId });
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!;
  return { token, companyId, bankId: bank.id };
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

async function serial(s: Ctx) {
  const r = await api(s, "/tax-invoice-serials", { prefix: "FP", year: 2026, startNo: 1, endNo: 100 });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}

async function employee(s: Ctx, extra: Record<string, unknown> = {}) {
  const r = await api(s, "/employees", { name: "Budi", baseSalary: "5000000", allowance: "0", ...extra });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string };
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

describe("F27 tax invoices PPNBM and XML export", () => {
  it("stores PPNBM, validates it and exposes it in list/CSV", async () => {
    const s = await setup();
    await serial(s);
    const bad = await api(s, "/tax-invoices", {
      date: "2026-01-05", direction: "OUT", partnerName: "A", dpp: "100", ppn: "11", ppnbm: "-1",
    });
    expect(bad.status).toBe(400);
    const r = await api(s, "/tax-invoices", {
      date: "2026-01-05", direction: "OUT", partnerName: "PT Mewah", partnerNpwp: "0123",
      transactionCode: "04", dpp: "1000000", ppn: "110000", ppnbm: "200000",
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.ppnbm).toBe("200000.0000");
    const list = await api(s, "/tax-invoices?month=2026-01");
    expect(list.body.data[0].ppnbm).toBe("200000.0000");
    const rep = await api(s, "/reports/vat-return?month=2026-01");
    expect(rep.body.ppnbm).toBe("200000.0000");
  });

  it("exports e-Faktur XML and SPT PPN CSV with PPNBM", async () => {
    const s = await setup();
    await serial(s);
    await api(s, "/tax-invoices", {
      date: "2026-01-10", direction: "OUT", partnerName: "PT Maju", partnerNpwp: "0123456789012345",
      transactionCode: "01", dpp: "1000000", ppn: "110000", ppnbm: "50000", description: "Barang A & B",
    });
    await api(s, "/tax-invoices", {
      date: "2026-01-12", direction: "IN", partnerName: "PT Supplier", dpp: "500000", ppn: "55000",
    });
    const xml = await raw(s, "/reports/efaktur.xml?month=2026-01");
    expect(xml.status).toBe(200);
    expect(xml.disposition).toContain("efaktur-2026-01.xml");
    expect(xml.text).toContain("<NoFakturPajak>");
    expect(xml.text).toContain("<KodeTransaksi>01</KodeTransaksi>");
    expect(xml.text).toContain("<DPP>1000000.0000</DPP>");
    expect(xml.text).toContain("<PPNBM>50000.0000</PPNBM>");
    expect(xml.text).toContain("<Keterangan>Barang A &amp; B</Keterangan>");
    const badDir = await raw(s, "/reports/efaktur.xml?direction=XX");
    expect(badDir.status).toBe(400);

    const csv = await raw(s, "/reports/vat-return.csv?month=2026-01");
    expect(csv.status).toBe(200);
    expect(csv.disposition).toContain("spt-ppn-2026-01.csv");
    const lines = csv.text.trim().split("\r\n");
    expect(lines[0]).toBe("Masa Pajak,Tanggal,No Faktur Pajak,Lawan,Arah,DPP,PPN,PPNBM");
    expect(lines.length).toBe(3);
    expect(lines[1].split(",")[4]).toBe("OUT");
    expect(lines[1].split(",")[7]).toBe("50000.0000");
  });

  it("vat return computes prior credit and overpayment", async () => {
    const s = await setup();
    await serial(s);
    await api(s, "/tax-invoices", {
      date: "2026-01-10", direction: "OUT", partnerName: "A", dpp: "1000000", ppn: "110000",
    });
    const rep = await api(s, "/reports/vat-return?month=2026-01&priorCredit=150000");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.prior_credit).toBe("150000.0000");
    expect(rep.body.payable).toBe("-40000.0000");
    expect(rep.body.status).toBe("LEBIH_BAYAR");
    expect(rep.body.overpayment).toBe("40000.0000");
    const neg = await api(s, "/reports/vat-return?month=2026-01&priorCredit=-1");
    expect(neg.status).toBe(400);
  });
});

describe("F27 payroll kind and true-up PPh 21", () => {
  it("validates kind and calculation tokens", async () => {
    const s = await setup();
    const emp = await employee(s);
    const badKind = await api(s, "/payrolls", {
      employeeId: emp.id, date: "2026-01-31", period: "2026-01", bankAccountId: s.bankId, kind: "XYZ",
    });
    expect(badKind.status).toBe(400);
    expect(badKind.body.message).toBe("Invalid payroll kind");
    const badCalc = await api(s, "/payrolls", {
      employeeId: emp.id, date: "2026-01-31", period: "2026-01", bankAccountId: s.bankId, calculation: "BOGUS",
    });
    expect(badCalc.status).toBe(400);
  });

  it("annual calculation with THR and true-up refund posts debit to tax account", async () => {
    const s = await setup();
    const emp = await employee(s, { ptkpStatus: "TK/0", pensionContribution: "0" });
    const jan = await api(s, "/payrolls", {
      employeeId: emp.id, date: "2026-01-31", period: "2026-01", bankAccountId: s.bankId,
      calculation: "RATE", pph21Rate: 20, kind: "REGULAR",
    });
    expect(jan.status, JSON.stringify(jan.body)).toBe(201);
    expect(jan.body.kind).toBe("REGULAR");
    // gross 5.000.000, impose 20% => 1.000.000 withheld
    expect(Number(jan.body.pph21)).toBe(1000000);

    const thr = await api(s, "/payrolls", {
      employeeId: emp.id, date: "2026-05-31", period: "2026-05", bankAccountId: s.bankId,
      gross: "5000000", pph21Rate: 20, kind: "THR",
    });
    expect(thr.status, JSON.stringify(thr.body)).toBe(201);
    expect(thr.body.kind).toBe("THR");

    // Dec true-up: YTD gross 15.000.000 -> annual tax well below 3.000.000 withheld -> refund
    const dec = await api(s, "/payrolls", {
      employeeId: emp.id, date: "2026-12-31", period: "2026-12", bankAccountId: s.bankId,
      gross: "5000000", calculation: "TRUE_UP", kind: "REGULAR",
    });
    expect(dec.status, JSON.stringify(dec.body)).toBe(201);
    expect(dec.body.calculation).toBe("TRUE_UP");
    const info = dec.body.pph21_info as any;
    expect(info.calculation).toBe("TRUE_UP");
    expect(Number(info.annualGross)).toBe(15000000);
    expect(Number(info.annualTax)).toBeLessThan(Number(info.ytdWithheld));
    expect(Number(dec.body.pph21)).toBeLessThan(0);

    const db = await getDb();
    const lines = await db.query<{ code: string; debit: string; credit: string }>(
      `SELECT a.code, jl.debit, jl.credit FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
        WHERE jl.journal_id = $1 ORDER BY a.code`,
      [dec.body.journal_id],
    );
    const taxLine = lines.rows.find((l) => l.code === "2200")!;
    expect(Number(taxLine.debit)).toBe(-Number(dec.body.pph21));
    expect(Number(taxLine.credit)).toBe(0);

    const list = await api(s, "/payrolls?period=2026-12");
    expect(list.body.data.some((p: any) => p.id === dec.body.id && p.kind === "REGULAR")).toBe(true);
  });
});

describe("F27 SPT Masa PPh 21 and e-Bupot PPh 23", () => {
  it("aggregates payroll per employee for SPT Masa PPh 21 with CSV", async () => {
    const s = await setup();
    const emp = await employee(s, { npwp: "0123456789012345", ptkpStatus: "K/0" });
    await api(s, "/payrolls", {
      employeeId: emp.id, date: "2026-01-31", period: "2026-01", bankAccountId: s.bankId,
      pph21Rate: 5, kind: "REGULAR",
    });
    await api(s, "/payrolls", {
      employeeId: emp.id, date: "2026-01-31", period: "2026-01", bankAccountId: s.bankId,
      gross: "1000000", pph21Rate: 5, kind: "BONUS",
    });
    const rep = await api(s, "/reports/pph21-spt?month=2026-01");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.month).toBe("2026-01");
    expect(rep.body.rows.length).toBe(1);
    expect(Number(rep.body.rows[0].entries)).toBe(2);
    expect(rep.body.rows[0].kinds).toBe("BONUS,REGULAR");
    expect(Number(rep.body.total.gross)).toBe(6000000);

    const csv = await raw(s, "/reports/pph21-spt.csv?month=2026-01");
    expect(csv.status).toBe(200);
    expect(csv.disposition).toContain("spt-pph21-2026-01.csv");
    const lines = csv.text.trim().split("\r\n");
    expect(lines[0]).toContain("Masa Pajak");
    expect(lines.length).toBe(2);
    const bad = await api(s, "/reports/pph21-spt?month=xx");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("month must be YYYY-MM");
  });

  it("lists PPh 23 withholdings as e-Bupot with NPWP and CSV", async () => {
    const s = await setup();
    const accounts = await api(s, "/accounts");
    const acc6200 = (accounts.body.data as { id: string; code: string }[]).find((a) => a.code === "6200")!;
    await api(s, "/pph23-withholdings", {
      date: "2026-01-15", type: "WITHHELD", counterpartName: "PT Jasa",
      taxObject: "Jasa Konsultan", baseAmount: "10000000",
      expenseAccountId: acc6200.id, bankAccountId: s.bankId,
    });
    const rep = await api(s, "/reports/pph23-bupot?month=2026-01");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.rows.length).toBe(1);
    expect(rep.body.rows[0].counterpart_name).toBe("PT Jasa");
    expect(Number(rep.body.rows[0].base_amount)).toBe(10000000);
    expect(Number(rep.body.total.amount)).toBe(200000);

    const csv = await raw(s, "/reports/pph23-bupot.csv?month=2026-01");
    expect(csv.status).toBe(200);
    expect(csv.disposition).toContain("e-bupot-pph23-2026-01.csv");
    const lines = csv.text.trim().split("\r\n");
    expect(lines[0]).toBe("Masa Pajak,Tahun Pajak,Nomor Bukti Potong,NPWP,Nama,Objek Pajak,Dasar Pemotongan,Tarif %,PPh 23");
    expect(lines.length).toBe(2);
    expect(lines[1].split(",")[0]).toBe("01");
    const bad = await api(s, "/reports/pph23-bupot?month=xx");
    expect(bad.status).toBe(400);
  });
});
