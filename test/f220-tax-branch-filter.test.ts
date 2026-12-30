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
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body };
}

interface Ctx {
  token: string;
  companyId: string;
  bankAccountId: string;
  acc: (code: string) => string;
  api: (path: string, body?: unknown, method?: string) => Promise<{ status: number; body: any }>;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f220${randomUUID()}@example.com`, password: "secret123", companyName: "F220 Filter Cabang Pajak" },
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
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, { token, companyId, body, method: method ?? (body !== undefined ? "POST" : "GET") });
  return { token, companyId, bankAccountId: bank.id, acc, api };
}

beforeAll(async () => {
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0, "127.0.0.1");
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  if (app) await app.close();
});

describe("F220: filter cabang pada laporan pajak", () => {
  it("menyimpan branchId faktur & bukti potong, memfilter vat-return / vat-invoice-list / withholding-recap", async () => {
    const s = await setup();
    const brA = await s.api("/branches", { name: "Cabang A" });
    expect(brA.status, JSON.stringify(brA.body)).toBe(201);
    const brB = await s.api("/branches", { name: "Cabang B" });
    expect(brB.status, JSON.stringify(brB.body)).toBe(201);
    const A = brA.body.id as string;
    const B = brB.body.id as string;

    // faktur pajak: 2 out (A, B) + 1 in (A) + 1 tanpa cabang
    const f1 = await s.api("/tax-invoices", {
      date: "2026-02-10", direction: "OUT", partnerName: "PT Alpha", taxInvoiceNo: "010.000-26.10000001",
      dpp: "1000000", ppn: "110000", branchId: A,
    });
    expect(f1.status, JSON.stringify(f1.body)).toBe(201);
    expect(f1.body.branch_id).toBe(A);
    const f2 = await s.api("/tax-invoices", {
      date: "2026-02-11", direction: "OUT", partnerName: "PT Beta", taxInvoiceNo: "010.000-26.10000002",
      dpp: "2000000", ppn: "220000", branchId: B,
    });
    expect(f2.status, JSON.stringify(f2.body)).toBe(201);
    const f3 = await s.api("/tax-invoices", {
      date: "2026-02-12", direction: "IN", partnerName: "PT Supplier", taxInvoiceNo: "010.000-26.10000003",
      dpp: "500000", ppn: "55000", branchId: A,
    });
    expect(f3.status).toBe(201);
    const f4 = await s.api("/tax-invoices", {
      date: "2026-02-13", direction: "OUT", partnerName: "PT Tanpa Cabang", taxInvoiceNo: "010.000-26.10000004",
      dpp: "400000", ppn: "44000",
    });
    expect(f4.status).toBe(201);

    // branchId invalid format / bukan milik perusahaan → 400
    const badFmt = await s.api("/tax-invoices", {
      date: "2026-02-14", direction: "OUT", partnerName: "PT X", taxInvoiceNo: "010.000-26.10000005",
      dpp: "100000", ppn: "11000", branchId: "not-a-uuid",
    });
    expect(badFmt.status).toBe(400);
    const badFk = await s.api("/tax-invoices", {
      date: "2026-02-14", direction: "OUT", partnerName: "PT Y", taxInvoiceNo: "010.000-26.10000006",
      dpp: "100000", ppn: "11000", branchId: randomUUID(),
    });
    expect(badFk.status).toBe(400);

    // vat-return
    const all = await s.api("/reports/vat-return?month=2026-02");
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(Number(all.body.output)).toBe(374000); // 110000+220000+44000
    const aVat = await s.api(`/reports/vat-return?month=2026-02&branchId=${A}`);
    expect(aVat.status, JSON.stringify(aVat.body)).toBe(200);
    expect(Number(aVat.body.output)).toBe(110000);
    expect(Number(aVat.body.input)).toBe(55000);
    expect(aVat.body.branch_id).toBe(A);
    expect(aVat.body.detail_out.length).toBe(1);
    expect(aVat.body.detail_in.length).toBe(1);
    const badVat = await s.api("/reports/vat-return?month=2026-02&branchId=xxx");
    expect(badVat.status).toBe(400);

    // vat-invoice-list
    const listA = await s.api(`/reports/vat-invoice-list?month=2026-02&branchId=${A}`);
    expect(listA.status, JSON.stringify(listA.body)).toBe(200);
    expect(listA.body.count).toBe(2);
    expect(listA.body.filters.branchId).toBe(A);
    const listB = await s.api(`/reports/vat-invoice-list?month=2026-02&branchId=${B}`);
    expect(listB.body.count).toBe(1);
    expect(listB.body.rows[0].partnerName).toBe("PT Beta");
    const csvResp = await fetch(
      `${base}/api/v1/reports/vat-invoice-list.csv?month=2026-02&branchId=${A}`,
      { headers: { Authorization: `Bearer ${s.token}`, "X-Company-Id": s.companyId } },
    );
    expect(csvResp.status).toBe(200);
    const csvText = await csvResp.text();
    expect(csvText).toContain("PT Alpha");
    expect(csvText).toContain("PT Supplier");
    expect(csvText).not.toContain("PT Beta");
    expect(csvText).not.toContain("PT Tanpa Cabang");

    // bukti potong: pph23 A, pph23 B, pph23 tanpa cabang
    const w1 = await s.api("/pph23-withholdings", {
      date: "2026-02-15", type: "WITHHELD", counterpartName: "PT Jasa A", taxObject: "Jasa Teknik",
      baseAmount: "1000000", expenseAccountId: s.acc("6200"), bankAccountId: s.bankAccountId, branchId: A,
    });
    expect(w1.status, JSON.stringify(w1.body)).toBe(201);
    const w2 = await s.api("/pph23-withholdings", {
      date: "2026-02-16", type: "WITHHELD", counterpartName: "PT Jasa B", taxObject: "Jasa Teknik",
      baseAmount: "2000000", expenseAccountId: s.acc("6200"), bankAccountId: s.bankAccountId, branchId: B,
    });
    expect(w2.status, JSON.stringify(w2.body)).toBe(201);
    const w3 = await s.api("/pph23-withholdings", {
      date: "2026-02-17", type: "WITHHELD", counterpartName: "PT Jasa C", taxObject: "Jasa Teknik",
      baseAmount: "3000000", expenseAccountId: s.acc("6200"), bankAccountId: s.bankAccountId,
    });
    expect(w3.status).toBe(201);

    const wAll = await s.api("/reports/withholding-recap?month=2026-02");
    expect(wAll.status, JSON.stringify(wAll.body)).toBe(200);
    expect(wAll.body.summary.count).toBe(3);
    const wA = await s.api(`/reports/withholding-recap?month=2026-02&branchId=${A}`);
    expect(wA.status, JSON.stringify(wA.body)).toBe(200);
    expect(wA.body.summary.count).toBe(1);
    expect(Number(wA.body.summary.base)).toBe(1000000);
    expect(wA.body.filters.branchId).toBe(A);
    const badWh = await s.api("/reports/withholding-recap?month=2026-02&branchId=nope");
    expect(badWh.status).toBe(400);
    const wCsv = await fetch(
      `${base}/api/v1/reports/withholding-recap.csv?month=2026-02&branchId=${B}`,
      { headers: { Authorization: `Bearer ${s.token}`, "X-Company-Id": s.companyId } },
    );
    expect(wCsv.status).toBe(200);
    const wCsvText = await wCsv.text();
    expect(wCsvText).toContain("PPh 23");
    expect(wCsvText).not.toContain("3000000");
  });

  it("branchId invalid ditolak pada bukti potong pph21 & pph final", async () => {
    const s = await setup();
    const bad21 = await s.api("/pph21-withholdings", {
      date: "2026-02-10", taxKind: "PPH21", type: "WITHHELD", counterpartName: "Budi",
      taxObjectCode: "21-100-02", taxObject: "Jasa", grossAmount: "1000000",
      expenseAccountId: s.acc("6200"), bankAccountId: s.bankAccountId, branchId: "zzz",
    });
    expect(bad21.status).toBe(400);
    const badFinal = await s.api("/pph-final-withholdings", {
      date: "2026-02-10", taxKind: "PPH_FINAL", type: "WITHHELD", counterpartName: "CV Maju",
      taxObject: "Jasa Konstruksi", baseAmount: "1000000", rate: "2",
      expenseAccountId: s.acc("6200"), bankAccountId: s.bankAccountId, branchId: "zzz",
    });
    expect(badFinal.status).toBe(400);
    const br = await s.api("/branches", { name: "Cabang F" });
    const okFinal = await s.api("/pph-final-withholdings", {
      date: "2026-02-10", taxKind: "PPH_FINAL", type: "WITHHELD", counterpartName: "CV Maju",
      taxObject: "Jasa Konstruksi", baseAmount: "1000000", rate: "2",
      expenseAccountId: s.acc("6200"), bankAccountId: s.bankAccountId, branchId: br.body.id,
    });
    expect(okFinal.status, JSON.stringify(okFinal.body)).toBe(201);
    const rec = await s.api(`/reports/withholding-recap?month=2026-02&branchId=${br.body.id}`);
    expect(rec.body.summary.count).toBe(1);
  });
});
