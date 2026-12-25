import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";
import { getDb } from "../src/db.js";
import { LedgerError } from "../src/ledger.js";
import {
  pph21Annual,
  pph21Ter,
  PTKP,
  PTKP_STATUSES,
  ptkpAmount,
  TER_TABLE_A,
  TER_TABLE_B,
  TER_TABLE_C,
  terCategory,
} from "../src/ledger/pph21.js";

let app: INestApplication;
let base: string;

async function call(path: string, opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {}) {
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
  bankAccountId: string;
  acc: (code: string) => string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `pp${randomUUID()}@example.com`, password: "secret123", companyName: "PPh Co" },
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
  return { token, companyId, bankAccountId: bank.id, acc };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, {
    token: s.token,
    companyId: s.companyId,
    body,
    method: method ?? (body !== undefined ? "POST" : "GET"),
  });
}

async function rawApi(s: Ctx, path: string) {
  const res = await fetch(`${base}/api/v1${path}`, {
    headers: { Authorization: `Bearer ${s.token}`, "X-Company-Id": s.companyId },
  });
  const text = await res.text();
  return {
    status: res.status,
    text,
    contentType: res.headers.get("content-type") ?? "",
    disposition: res.headers.get("content-disposition") ?? "",
  };
}

async function makeEmployee(s: Ctx, name: string, baseSalary: string, ptkpStatus = "TK/0", allowance = "0") {
  const r = await api(s, "/employees", { name, baseSalary, allowance, ptkpStatus });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; name: string; ptkp_status: string };
}

async function makeContact(s: Ctx, name: string) {
  const r = await api(s, "/contacts", { type: "BOTH", code: `C-${randomUUID().slice(0, 8)}`, name });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string; name: string };
}

async function makePayroll(s: Ctx, empId: string, extra: Record<string, unknown> = {}) {
  const r = await api(s, "/payrolls", {
    employeeId: empId,
    date: "2026-01-31",
    period: "2026-01",
    bankAccountId: s.bankAccountId,
    ...extra,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as Record<string, any>;
}

async function getJournal(s: Ctx, journalId: string) {
  const r = await api(s, `/journals/${journalId}`);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as {
    status: string;
    source: string;
    memo: string;
    date: string;
    lines: { code: string; debit: string; credit: string }[];
  };
}

function lineMap(j: { lines: { code: string; debit: string; credit: string }[] }) {
  return Object.fromEntries(j.lines.map((l) => [l.code, l]));
}

async function createWithheld(s: Ctx, extra: Record<string, unknown> = {}) {
  const r = await api(s, "/pph23-withholdings", {
    date: "2026-01-15",
    type: "WITHHELD",
    counterpartName: "PT Jasa",
    taxObject: "Jasa Konsultan",
    baseAmount: "10000000",
    expenseAccountId: s.acc("6200"),
    bankAccountId: s.bankAccountId,
    ...extra,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as Record<string, any>;
}

async function createReceived(s: Ctx, extra: Record<string, unknown> = {}) {
  const r = await api(s, "/pph23-withholdings", {
    date: "2026-01-20",
    type: "RECEIVED",
    counterpartName: "PT Pelanggan",
    taxObject: "Jasa Perbaikan",
    baseAmount: "10000000",
    bankAccountId: s.bankAccountId,
    ...extra,
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as Record<string, any>;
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

describe("PPh 21 calculation library", () => {
  it("exposes PTKP statuses and amounts", () => {
    expect(PTKP_STATUSES.length).toBe(12);
    expect(ptkpAmount("TK/0")).toBe(54_000_000);
    expect(ptkpAmount("K/0")).toBe(58_500_000);
    expect(ptkpAmount("K/3")).toBe(72_000_000);
    expect(ptkpAmount("K/I/0")).toBe(112_500_000);
    expect(ptkpAmount("K/I/3")).toBe(126_000_000);
    expect(PTKP["TK/1"]).toBe(58_500_000);
  });

  it("rejects unknown PTKP status", () => {
    try {
      ptkpAmount("XX/0");
      throw new Error("should throw");
    } catch (e) {
      expect(e).toBeInstanceOf(LedgerError);
      expect((e as LedgerError).message).toBe("Invalid PTKP status");
      expect((e as LedgerError).status).toBe(400);
    }
  });

  it("maps PTKP statuses to TER categories A/B/C", () => {
    for (const s of ["TK/0", "TK/1", "K/0"]) expect(terCategory(s)).toBe("A");
    for (const s of ["TK/2", "TK/3", "K/1", "K/2"]) expect(terCategory(s)).toBe("B");
    for (const s of ["K/3", "K/I/0", "K/I/1", "K/I/2", "K/I/3"]) expect(terCategory(s)).toBe("C");
  });

  it("has complete TER tables with the zero brackets", () => {
    expect(TER_TABLE_A.length).toBeGreaterThan(40);
    expect(TER_TABLE_B.length).toBeGreaterThan(35);
    expect(TER_TABLE_C.length).toBeGreaterThan(35);
    expect(TER_TABLE_A[0]).toMatchObject({ min: 0, max: 5_400_000, rate: 0 });
    expect(TER_TABLE_B[0]).toMatchObject({ min: 0, max: 6_200_000, rate: 0 });
    expect(TER_TABLE_C[0]).toMatchObject({ min: 0, max: 6_600_000, rate: 0 });
    expect(TER_TABLE_A[TER_TABLE_A.length - 1].rate).toBe(35);
    expect(TER_TABLE_B[TER_TABLE_B.length - 1].rate).toBe(35);
    expect(TER_TABLE_C[TER_TABLE_C.length - 1].rate).toBe(35);
  });

  it("computes TER monthly PPh 21 (8jt TK/0 = 120000) with floor rounding", () => {
    expect(pph21Ter(8_000_000, "TK/0")).toBe(120_000);
    expect(pph21Ter("8000000", "K/0")).toBe(120_000);
    expect(pph21Ter(8_000_100, "TK/0")).toBe(120_001);
    expect(pph21Ter(5_400_000, "TK/0")).toBe(0);
    expect(pph21Ter(6_600_000, "K/I/0")).toBe(0);
    expect(pph21Ter(8_000_000, "K/2")).toBe(80_000);
    expect(pph21Ter(12_500_000, "TK/0")).toBe(500_000);
  });

  it("computes annual PPh 21 with biaya jabatan and progressive brackets", () => {
    expect(pph21Annual(120_000_000, "TK/0")).toEqual({
      ptkp: 54_000_000,
      biayaJabatan: 6_000_000,
      pension: 0,
      pkp: 60_000_000,
      tax: 3_000_000,
    });
    expect(pph21Annual(600_000_000, "TK/0")).toEqual({
      ptkp: 54_000_000,
      biayaJabatan: 6_000_000,
      pension: 0,
      pkp: 540_000_000,
      tax: 106_000_000,
    });
    expect(pph21Annual(120_000_000, "TK/0", 2_400_000)).toEqual({
      ptkp: 54_000_000,
      biayaJabatan: 6_000_000,
      pension: 2_400_000,
      pkp: 57_600_000,
      tax: 2_880_000,
    });
    const low = pph21Annual(60_000_000, "TK/0");
    expect(low.biayaJabatan).toBe(3_000_000);
    expect(low.pkp).toBe(3_000_000);
    expect(low.tax).toBe(150_000);
    expect(pph21Annual(50_000_000, "TK/0")).toEqual({
      ptkp: 54_000_000,
      biayaJabatan: 2_500_000,
      pension: 0,
      pkp: 0,
      tax: 0,
    });
  });
});

describe("PPh 21 employees and payroll", () => {
  it("rejects invalid PTKP status on create and update", async () => {
    const s = await setup();
    const bad = await api(s, "/employees", { name: "Bad", baseSalary: "5000000", ptkpStatus: "ZZ/9" });
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("Invalid PTKP status");

    const emp = await makeEmployee(s, "Good", "5000000", "K/1");
    expect(emp.ptkp_status).toBe("K/1");
    const upd = await api(s, `/employees/${emp.id}`, { ptkpStatus: "ZZ/9" }, "PUT");
    expect(upd.status).toBe(400);
    expect(upd.body.message).toBe("Invalid PTKP status");
  });

  it("keeps default RATE calculation behavior", async () => {
    const s = await setup();
    const emp = await makeEmployee(s, "Budi", "5000000", "TK/0", "500000");
    const p = await makePayroll(s, emp.id);
    expect(p.calculation).toBe("RATE");
    expect(p.ptkp_status).toBe("TK/0");
    expect(Number(p.pph21)).toBe(0);
    expect(p.pph21_info).toMatchObject({ calculation: "RATE", ptkpStatus: "TK/0" });

    const p2 = await makePayroll(s, emp.id, { pph21Rate: 2 });
    expect(Number(p2.gross)).toBe(5_500_000);
    expect(Number(p2.pph21)).toBe(110_000);
    expect(Number(p2.net)).toBe(5_390_000);
    expect(p2.calculation).toBe("RATE");
  });

  it("creates payroll with TER calculation and posts journal", async () => {
    const s = await setup();
    const emp = await makeEmployee(s, "Budi", "8000000", "TK/0");
    const p = await makePayroll(s, emp.id, { calculation: "TER" });
    expect(p.calculation).toBe("TER");
    expect(Number(p.gross)).toBe(8_000_000);
    expect(Number(p.pph21)).toBe(120_000);
    expect(Number(p.net)).toBe(7_880_000);
    expect(p.pph21_info).toMatchObject({
      calculation: "TER",
      ptkpStatus: "TK/0",
      terCategory: "A",
      terRate: 1.5,
    });

    const j = await getJournal(s, p.journal_id);
    const m = lineMap(j);
    expect(Number(m["6100"].debit)).toBe(8_000_000);
    expect(Number(m["2200"].credit)).toBe(120_000);
    expect(Number((m["1110"] ?? m["1100"]).credit)).toBe(7_880_000);
  });

  it("uses TER category B for K/2 payroll", async () => {
    const s = await setup();
    const emp = await makeEmployee(s, "Sari", "8000000", "K/2");
    const p = await makePayroll(s, emp.id, { calculation: "TER" });
    expect(Number(p.pph21)).toBe(80_000);
    expect(p.pph21_info.terCategory).toBe("B");
    expect(p.pph21_info.terRate).toBe(1);
  });

  it("creates payroll with ANNUAL calculation", async () => {
    const s = await setup();
    const emp = await makeEmployee(s, "Ani", "10000000", "TK/0");
    const p = await makePayroll(s, emp.id, { calculation: "ANNUAL" });
    expect(p.calculation).toBe("ANNUAL");
    expect(Number(p.pph21)).toBe(250_000);
    expect(Number(p.net)).toBe(9_750_000);
    expect(p.pph21_info).toMatchObject({
      calculation: "ANNUAL",
      ptkpStatus: "TK/0",
      annualGross: 120_000_000,
      biayaJabatan: 6_000_000,
      pkp: 60_000_000,
      annualTax: 3_000_000,
    });
  });

  it("rejects invalid payroll calculation", async () => {
    const s = await setup();
    const emp = await makeEmployee(s, "Budi", "5000000");
    const r = await api(s, "/payrolls", {
      employeeId: emp.id,
      date: "2026-01-31",
      period: "2026-01",
      bankAccountId: s.bankAccountId,
      calculation: "FLAT",
    });
    expect(r.status).toBe(400);
    expect(r.body.message).toBe("Invalid calculation");
  });

  it("lists payrolls with calculation and pph21_info", async () => {
    const s = await setup();
    const emp = await makeEmployee(s, "Budi", "8000000", "TK/0");
    const p = await makePayroll(s, emp.id, { calculation: "TER" });
    const list = await api(s, "/payrolls?period=2026-01");
    expect(list.status).toBe(200);
    const row = (list.body.data as any[]).find((x) => x.id === p.id)!;
    expect(row.calculation).toBe("TER");
    expect(row.pph21_info.terCategory).toBe("A");
    expect(row.ptkp_status).toBe("TK/0");
  });
});

describe("PPh 23 withholdings", () => {
  it("creates WITHHELD withholding with default 2% rate and posts journal", async () => {
    const s = await setup();
    const r = await createWithheld(s);
    expect(r.number).toBe("BP23-000001");
    expect(r.type).toBe("WITHHELD");
    expect(Number(r.baseAmount)).toBe(10_000_000);
    expect(Number(r.rate)).toBe(2);
    expect(Number(r.amount)).toBe(200_000);
    expect(r.expenseAccount).toBe("Beban Sewa");
    expect(r.revenueAccount).toBeNull();
    expect(r.bankAccount).toBe("Bank");
    expect(r.status).toBe("POSTED");
    expect(r.journalNumber).toBeTruthy();

    const j = await getJournal(s, r.journalId);
    expect(j.source).toBe("BP23-000001");
    expect(j.memo).toBe("PPh 23 dipotong PT Jasa - Jasa Konsultan");
    const m = lineMap(j);
    expect(Number(m["6200"].debit)).toBe(10_000_000);
    expect(Number(m["2200"].credit)).toBe(200_000);
    expect(Number(m["1110"].credit)).toBe(9_800_000);
  });

  it("increments BP23 numbers and uses explicit rate", async () => {
    const s = await setup();
    const a = await createWithheld(s);
    const b = await createWithheld(s, { rate: 15, note: "sewa", date: "2026-01-16" });
    expect(a.number).toBe("BP23-000001");
    expect(b.number).toBe("BP23-000002");
    expect(Number(b.rate)).toBe(15);
    expect(Number(b.amount)).toBe(1_500_000);
    expect(b.note).toBe("sewa");
  });

  it("defaults rate from first active PPH23 master tax", async () => {
    const s = await setup();
    const taxes = await api(s, "/taxes");
    const pph23 = (taxes.body.data as any[]).find((t) => t.code === "PPH23")!;
    const upd = await api(s, `/taxes/${pph23.id}`, { rate: 4 }, "PUT");
    expect(upd.status).toBe(200);
    const r = await createWithheld(s);
    expect(Number(r.rate)).toBe(4);
    expect(Number(r.amount)).toBe(400_000);
  });

  it("creates RECEIVED withholding using default revenue 4100 and prepaid 1160", async () => {
    const s = await setup();
    const r = await createReceived(s);
    expect(r.type).toBe("RECEIVED");
    expect(r.number).toBe("BP23-000001");
    expect(Number(r.amount)).toBe(200_000);
    expect(r.revenueAccount).toBe("Pendapatan Penjualan");
    expect(r.expenseAccount).toBeNull();
    const j = await getJournal(s, r.journalId);
    expect(j.memo).toBe("PPh 23 dipotong pihak lain PT Pelanggan - Jasa Perbaikan");
    const m = lineMap(j);
    expect(Number(m["1110"].debit)).toBe(9_800_000);
    expect(Number(m["1160"].debit)).toBe(200_000);
    expect(Number(m["4100"].credit)).toBe(10_000_000);
  });

  it("creates RECEIVED withholding using explicit revenue account", async () => {
    const s = await setup();
    const r = await createReceived(s, { revenueAccountId: s.acc("4200") });
    expect(r.revenueAccount).toBe("Pendapatan Lain");
    const j = await getJournal(s, r.journalId);
    const m = lineMap(j);
    expect(Number(m["4200"].credit)).toBe(10_000_000);
  });

  it("validates required fields, type, date, base amount and rate", async () => {
    const s = await setup();
    const base = {
      date: "2026-01-15",
      type: "WITHHELD",
      counterpartName: "PT Jasa",
      taxObject: "Jasa",
      baseAmount: "1000000",
      expenseAccountId: s.acc("6200"),
      bankAccountId: s.bankAccountId,
    };
    const bads = [
      { ...base, date: "2026-13-40" },
      { ...base, type: "OTHER" },
      { ...base, counterpartName: "" },
      { ...base, taxObject: "" },
      { ...base, baseAmount: "0" },
      { ...base, baseAmount: "-100" },
      { ...base, rate: 0 },
      { ...base, rate: 101 },
    ];
    for (const b of bads) {
      const r = await api(s, "/pph23-withholdings", b);
      expect(r.status, JSON.stringify(b)).toBe(400);
    }
  });

  it("rejects unknown bank account and contact with exact messages", async () => {
    const s = await setup();
    const badBank = await api(s, "/pph23-withholdings", {
      date: "2026-01-15",
      type: "WITHHELD",
      counterpartName: "PT Jasa",
      taxObject: "Jasa",
      baseAmount: "1000000",
      expenseAccountId: s.acc("6200"),
      bankAccountId: randomUUID(),
    });
    expect(badBank.status).toBe(400);
    expect(badBank.body.message).toBe("Bank account not found");

    const noBank = await api(s, "/pph23-withholdings", {
      date: "2026-01-15",
      type: "WITHHELD",
      counterpartName: "PT Jasa",
      taxObject: "Jasa",
      baseAmount: "1000000",
      expenseAccountId: s.acc("6200"),
    });
    expect(noBank.status).toBe(400);
    expect(noBank.body.message).toBe("Bank account not found");

    const badContact = await api(s, "/pph23-withholdings", {
      date: "2026-01-15",
      type: "WITHHELD",
      counterpartName: "PT Jasa",
      taxObject: "Jasa",
      baseAmount: "1000000",
      expenseAccountId: s.acc("6200"),
      bankAccountId: s.bankAccountId,
      contactId: randomUUID(),
    });
    expect(badContact.status).toBe(400);
    expect(badContact.body.message).toBe("Contact not found");
  });

  it("stores valid contact id", async () => {
    const s = await setup();
    const c = await makeContact(s, "PT Jasa");
    const r = await createWithheld(s, { contactId: c.id });
    expect(r.contactId).toBe(c.id);
  });

  it("rejects expense account of wrong type or missing", async () => {
    const s = await setup();
    const wrong = await api(s, "/pph23-withholdings", {
      date: "2026-01-15",
      type: "WITHHELD",
      counterpartName: "PT Jasa",
      taxObject: "Jasa",
      baseAmount: "1000000",
      expenseAccountId: s.acc("4100"),
      bankAccountId: s.bankAccountId,
    });
    expect(wrong.status).toBe(400);
    expect(wrong.body.message).toBe("Expense account must be an EXPENSE account");

    const missing = await api(s, "/pph23-withholdings", {
      date: "2026-01-15",
      type: "WITHHELD",
      counterpartName: "PT Jasa",
      taxObject: "Jasa",
      baseAmount: "1000000",
      bankAccountId: s.bankAccountId,
    });
    expect(missing.status).toBe(400);
    expect(missing.body.message).toBe("Expense account must be an EXPENSE account");
  });

  it("rejects revenue account of wrong type or missing", async () => {
    const s = await setup();
    const wrong = await api(s, "/pph23-withholdings", {
      date: "2026-01-15",
      type: "RECEIVED",
      counterpartName: "PT Pelanggan",
      taxObject: "Jasa",
      baseAmount: "1000000",
      revenueAccountId: s.acc("6100"),
      bankAccountId: s.bankAccountId,
    });
    expect(wrong.status).toBe(400);
    expect(wrong.body.message).toBe("Revenue account must be a REVENUE account");

    const missing = await api(s, "/pph23-withholdings", {
      date: "2026-01-15",
      type: "RECEIVED",
      counterpartName: "PT Pelanggan",
      taxObject: "Jasa",
      baseAmount: "1000000",
      revenueAccountId: randomUUID(),
      bankAccountId: s.bankAccountId,
    });
    expect(missing.status).toBe(400);
    expect(missing.body.message).toBe("Revenue account not found");
  });

  it("gets withholding detail and 404 for unknown id", async () => {
    const s = await setup();
    const r = await createWithheld(s);
    const got = await api(s, `/pph23-withholdings/${r.id}`);
    expect(got.status).toBe(200);
    expect(got.body.id).toBe(r.id);
    expect(got.body.number).toBe(r.number);

    const missing = await api(s, `/pph23-withholdings/${randomUUID()}`);
    expect(missing.status).toBe(404);
    expect(missing.body.message).toBe("PPh 23 withholding not found");
  });

  it("lists withholdings with month/type filters and totals", async () => {
    const s = await setup();
    const a = await createWithheld(s, { date: "2026-01-15" });
    const b = await createWithheld(s, { date: "2026-01-16", baseAmount: "5000000" });
    const c = await createReceived(s, { date: "2026-02-10", baseAmount: "20000000" });
    const all = await api(s, "/pph23-withholdings");
    expect(all.status).toBe(200);
    expect(all.body.data.length).toBe(3);
    expect(Number(all.body.total.baseAmount)).toBe(35_000_000);
    expect(Number(all.body.total.amount)).toBe(
      Number(a.amount) + Number(b.amount) + Number(c.amount),
    );
    expect(all.body.data[0].id).toBe(c.id);

    const jan = await api(s, "/pph23-withholdings?month=2026-01");
    expect(jan.body.data.length).toBe(2);
    expect(Number(jan.body.total.baseAmount)).toBe(15_000_000);

    const received = await api(s, "/pph23-withholdings?type=RECEIVED");
    expect(received.body.data.length).toBe(1);
    expect(received.body.data[0].id).toBe(c.id);

    const janWithheld = await api(s, "/pph23-withholdings?month=2026-01&type=WITHHELD");
    expect(janWithheld.body.data.length).toBe(2);

    const badMonth = await api(s, "/pph23-withholdings?month=2026-1");
    expect(badMonth.status).toBe(400);
  });

  it("voids withholding with reversal journal and rejects double void", async () => {
    const s = await setup();
    const r = await createWithheld(s);
    const v = await api(s, `/pph23-withholdings/${r.id}/void`, {});
    expect(v.status, JSON.stringify(v.body)).toBe(200);
    expect(v.body.status).toBe("VOID");
    expect(v.body.voidJournalId).toBeTruthy();
    expect(v.body.voidJournalId).not.toBe(r.journalId);

    const rev = await getJournal(s, v.body.voidJournalId);
    expect(rev.memo).toContain("Reversal of PPh 23 withholding");
    const m = lineMap(rev);
    expect(Number(m["6200"].credit)).toBe(10_000_000);
    expect(Number(m["2200"].debit)).toBe(200_000);
    expect(Number(m["1110"].debit)).toBe(9_800_000);

    const v2 = await api(s, `/pph23-withholdings/${r.id}/void`, {});
    expect(v2.status).toBe(409);
    expect(v2.body.message).toBe("PPh 23 withholding already voided");
  });

  it("keeps voided withholding in list with VOID status and totals", async () => {
    const s = await setup();
    const a = await createWithheld(s);
    const b = await createWithheld(s, { baseAmount: "5000000" });
    await api(s, `/pph23-withholdings/${a.id}/void`, {});
    const list = await api(s, "/pph23-withholdings");
    expect(list.body.data.length).toBe(2);
    expect(Number(list.body.total.baseAmount)).toBe(15_000_000);
    expect(list.body.data.find((x: any) => x.id === a.id).status).toBe("VOID");
    expect(list.body.data.find((x: any) => x.id === b.id).status).toBe("POSTED");
  });

  it("rejects creating withholding in a closed period with 409", async () => {
    const s = await setup();
    const j = await api(s, "/journals", {
      date: "2026-01-10",
      lines: [
        { code: "1100", debit: "100000" },
        { code: "4100", credit: "100000" },
      ],
    });
    expect(j.status, JSON.stringify(j.body)).toBe(201);
    const close = await api(s, "/period-closings", { period: "2026-01" });
    expect(close.status, JSON.stringify(close.body)).toBe(201);
    const r = await api(s, "/pph23-withholdings", {
      date: "2026-01-15",
      type: "WITHHELD",
      counterpartName: "PT Jasa",
      taxObject: "Jasa",
      baseAmount: "1000000",
      expenseAccountId: s.acc("6200"),
      bankAccountId: s.bankAccountId,
    });
    expect(r.status).toBe(409);
  });
});

describe("PPh 23 and PPh 21 SPT reports", () => {
  it("builds pph23-return for month with grouped rows and totals, excluding VOID", async () => {
    const s = await setup();
    await createWithheld(s, { date: "2026-01-15", baseAmount: "10000000" });
    await createWithheld(s, { date: "2026-01-16", baseAmount: "5000000" });
    const v = await createWithheld(s, { date: "2026-01-17", baseAmount: "20000000" });
    await api(s, `/pph23-withholdings/${v.id}/void`, {});
    await createReceived(s, { date: "2026-01-20", baseAmount: "10000000" });
    await createWithheld(s, { date: "2026-02-01", baseAmount: "1000000" });

    const rep = await api(s, "/reports/pph23-return?month=2026-01");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.month).toBe("2026-01");
    expect(rep.body.rows.length).toBe(2);
    const withheld = (rep.body.rows as any[]).find((r) => r.type === "WITHHELD")!;
    expect(withheld.count).toBe(2);
    expect(Number(withheld.baseAmount)).toBe(15_000_000);
    expect(Number(withheld.amount)).toBe(300_000);
    const received = (rep.body.rows as any[]).find((r) => r.type === "RECEIVED")!;
    expect(received.count).toBe(1);
    expect(Number(received.baseAmount)).toBe(10_000_000);
    expect(Number(received.amount)).toBe(200_000);
    expect(Number(rep.body.totals.withheld.baseAmount)).toBe(15_000_000);
    expect(Number(rep.body.totals.withheld.amount)).toBe(300_000);
    expect(Number(rep.body.totals.received.baseAmount)).toBe(10_000_000);
    expect(Number(rep.body.totals.received.amount)).toBe(200_000);
    expect(Number(rep.body.totals.baseAmount)).toBe(25_000_000);
    expect(Number(rep.body.totals.amount)).toBe(500_000);
  });

  it("groups pph23-return rows with same counterpart and tax object", async () => {
    const s = await setup();
    await createWithheld(s, { date: "2026-01-15", baseAmount: "10000000" });
    await createWithheld(s, { date: "2026-01-16", baseAmount: "5000000" });
    const rep = await api(s, "/reports/pph23-return?month=2026-01");
    expect(rep.body.rows.length).toBe(1);
    expect(rep.body.rows[0].count).toBe(2);
    expect(Number(rep.body.rows[0].baseAmount)).toBe(15_000_000);
    expect(Number(rep.body.rows[0].amount)).toBe(300_000);
  });

  it("rejects invalid month on pph23-return", async () => {
    const s = await setup();
    const bad = await api(s, "/reports/pph23-return?month=2026-13");
    expect(bad.status).toBe(400);
    expect(bad.body.message).toBe("month must be YYYY-MM");
    const bad2 = await api(s, "/reports/pph23-return?month=xx");
    expect(bad2.status).toBe(400);
    expect(bad2.body.message).toBe("month must be YYYY-MM");
  });

  it("exports pph23-return CSV with headers and rows", async () => {
    const s = await setup();
    await createWithheld(s, { date: "2026-01-15", baseAmount: "10000000" });
    await createReceived(s, { date: "2026-01-20", baseAmount: "10000000" });
    const csv = await rawApi(s, "/reports/pph23-return.csv?month=2026-01");
    expect(csv.status).toBe(200);
    expect(csv.contentType).toContain("text/csv");
    expect(csv.contentType).toContain("charset=utf-8");
    expect(csv.disposition).toContain("attachment");
    expect(csv.disposition).toContain("pph23-return-2026-01.csv");
    const lines = csv.text.trim().split("\r\n");
    expect(lines[0]).toBe("Bulan,Jenis,Nama Pemotong/Dipotong,Objek Pajak,Jumlah,Dasar,Tarif,PPh 23");
    expect(lines.length).toBe(3);
    expect(lines.some((l) => l.includes("2026-01,WITHHELD,PT Jasa,Jasa Konsultan,1,"))).toBe(true);
    expect(lines.some((l) => l.includes("2026-01,RECEIVED,PT Pelanggan,Jasa Perbaikan,1,"))).toBe(true);
    expect(lines.find((l) => l.includes("WITHHELD"))).toContain("200000.0000");
  });

  it("rejects invalid month on pph23-return CSV", async () => {
    const s = await setup();
    const r = await rawApi(s, "/reports/pph23-return.csv?month=xx");
    expect(r.status).toBe(400);
  });

  it("builds pph21-summary per employee for a year, excluding void and other years", async () => {
    const s = await setup();
    const ani = await makeEmployee(s, "Ani", "8000000", "TK/0");
    const budi = await makeEmployee(s, "Budi", "10000000", "K/1");
    const npwpUpdate = await api(s, `/employees/${ani.id}`, { npwp: "123456" }, "PUT");
    expect(npwpUpdate.status).toBe(200);

    const a1 = await makePayroll(s, ani.id, {
      date: "2026-01-31", period: "2026-01", calculation: "TER", pph21Rate: 0, gross: "8000000",
    });
    const b1 = await makePayroll(s, budi.id, {
      date: "2026-01-31", period: "2026-01", calculation: "RATE", pph21Rate: 2, gross: "10000000",
    });
    const b2 = await makePayroll(s, budi.id, {
      date: "2026-02-28", period: "2026-02", calculation: "RATE", pph21Rate: 2, gross: "10000000",
    });
    const b3 = await makePayroll(s, budi.id, {
      date: "2026-03-31", period: "2026-03", calculation: "RATE", pph21Rate: 2, gross: "10000000",
    });
    await api(s, `/payrolls/${b3.id}/void`, {});
    await makePayroll(s, budi.id, {
      date: "2025-12-31", period: "2025-12", calculation: "RATE", pph21Rate: 2, gross: "10000000",
    });

    expect(Number(a1.pph21)).toBe(120_000);
    expect(Number(b1.pph21)).toBe(200_000);
    expect(Number(b2.pph21)).toBe(200_000);

    const rep = await api(s, "/reports/pph21-summary?year=2026");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.year).toBe("2026");
    expect(rep.body.rows.length).toBe(2);
    expect(rep.body.rows[0].employeeName).toBe("Ani");
    expect(rep.body.rows[0].npwp).toBe("123456");
    expect(rep.body.rows[0].ptkpStatus).toBe("TK/0");
    expect(rep.body.rows[0].months).toBe(1);
    expect(Number(rep.body.rows[0].gross)).toBe(8_000_000);
    expect(Number(rep.body.rows[0].pph21)).toBe(120_000);
    expect(Number(rep.body.rows[0].net)).toBe(7_880_000);

    expect(rep.body.rows[1].employeeName).toBe("Budi");
    expect(rep.body.rows[1].months).toBe(2);
    expect(Number(rep.body.rows[1].gross)).toBe(20_000_000);
    expect(Number(rep.body.rows[1].pph21)).toBe(400_000);
    expect(Number(rep.body.rows[1].net)).toBe(19_600_000);

    expect(Number(rep.body.total.gross)).toBe(28_000_000);
    expect(Number(rep.body.total.pph21)).toBe(520_000);
    expect(Number(rep.body.total.net)).toBe(27_480_000);
  });

  it("exports pph21-summary CSV", async () => {
    const s = await setup();
    const emp = await makeEmployee(s, "Budi", "8000000", "TK/0");
    await api(s, `/employees/${emp.id}`, { npwp: "999" }, "PUT");
    await makePayroll(s, emp.id, { date: "2026-01-31", period: "2026-01", calculation: "TER" });
    const csv = await rawApi(s, "/reports/pph21-summary.csv?year=2026");
    expect(csv.status).toBe(200);
    expect(csv.contentType).toContain("text/csv");
    expect(csv.contentType).toContain("charset=utf-8");
    expect(csv.disposition).toContain("attachment");
    expect(csv.disposition).toContain("pph21-summary-2026.csv");
    const lines = csv.text.trim().split("\r\n");
    expect(lines[0]).toBe("Tahun,Nama,NPWP,PTKP,Bulan,Bruto,PPh 21,Iuran Pensiun,BPJS Kesehatan,Neto");
    expect(lines.length).toBe(2);
    expect(lines[1]).toBe("2026,Budi,999,TK/0,1,8000000.0000,120000.0000,0.0000,0.0000,7880000.0000");
  });

  it("withholds iuran pensiun and BPJS, posts liability 2210", async () => {
    const s = await setup();
    const emp = await api(s, "/employees", {
      name: "Sari", baseSalary: "8000000", ptkpStatus: "TK/0",
      pensionContribution: "200000", bpjsHealth: "100000",
    });
    expect(emp.status, JSON.stringify(emp.body)).toBe(201);
    expect(emp.body.pension_contribution).toBe("200000.0000");
    expect(emp.body.bpjs_health).toBe("100000.0000");
    const upd = await api(s, `/employees/${emp.body.id}`, { bpjsHealth: "150000" }, "PUT");
    expect(upd.body.bpjs_health).toBe("150000.0000");

    const p = await makePayroll(s, emp.body.id, { pph21Rate: "0" });
    expect(p.pension_contribution).toBe("200000.0000");
    expect(p.bpjs_health).toBe("150000.0000");
    expect(p.total_deductions).toBe("350000.0000");
    expect(p.net).toBe("7650000.0000");
    const m = lineMap(await getJournal(s, p.journal_id));
    expect(m["6100"].debit).toBe("8000000.0000");
    expect(m["2210"].credit).toBe("350000.0000");

    const list = await api(s, "/payrolls?period=2026-01");
    expect(list.body.data[0].pension_contribution).toBe("200000.0000");
    const sum = await api(s, "/reports/payroll-summary?period=2026-01");
    expect(Number(sum.body.total_pension)).toBe(200000);
    expect(Number(sum.body.total_bpjs)).toBe(150000);

    const tooMuch = await api(s, "/payrolls", {
      employeeId: emp.body.id, date: "2026-02-28", period: "2026-02",
      bankAccountId: s.bankAccountId, gross: "100000", pensionContribution: "200000",
    });
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.body.message).toBe("Deductions exceed gross salary");
  });

  it("1721-A1 aggregates the year and reconciles withheld vs annual tax", async () => {
    const s = await setup();
    const emp = await api(s, "/employees", {
      name: "Rina", npwp: "0123456789012345", position: "Staff",
      baseSalary: "30000000", ptkpStatus: "TK/0", pensionContribution: "100000",
    });
    expect(emp.status, JSON.stringify(emp.body)).toBe(201);
    await makePayroll(s, emp.body.id, { period: "2026-01", date: "2026-01-31", pph21Rate: "5" });
    await makePayroll(s, emp.body.id, { period: "2026-02", date: "2026-02-28", pph21Rate: "5" });

    const rep = await api(s, "/reports/pph21-1721-a1?year=2026");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.rows.length).toBe(1);
    const row = rep.body.rows[0];
    expect(row.months).toBe(2);
    expect(Number(row.gross)).toBe(60000000);
    expect(Number(row.pension_contribution)).toBe(200000);
    const annual = pph21Annual(60_000_000, "TK/0", 200_000);
    expect(annual.tax).toBeGreaterThan(0);
    expect(Number(row.tax_annual)).toBe(annual.tax);
    expect(Number(row.tax_withheld)).toBe(3000000);
    expect(Number(row.tax_difference)).toBe(annual.tax - 3000000);
    expect(Number(rep.body.total.tax_annual)).toBe(annual.tax);

    const csv = await rawApi(s, "/reports/pph21-1721-a1.csv?year=2026");
    expect(csv.contentType).toContain("text/csv");
    expect(csv.disposition).toContain("1721-A1-2026.csv");
    const lines = csv.text.trim().split("\r\n");
    expect(lines[0]).toContain("PPh 21 Terutang");
    expect(lines.length).toBe(2);
    expect(lines[1]).toContain("Rina");

    const bad = await api(s, "/reports/pph21-1721-a1?year=26");
    expect(bad.status).toBe(400);
  });

  it("rejects invalid year on pph21-summary", async () => {
    const s = await setup();
    const r = await api(s, "/reports/pph21-summary?year=26");
    expect(r.status).toBe(400);
    expect(r.body.message).toBe("year must be YYYY");
  });
});
