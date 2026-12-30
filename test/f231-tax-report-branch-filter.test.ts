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
  csv: (path: string) => Promise<{ status: number; text: string }>;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f231${randomUUID()}@example.com`, password: "secret123", companyName: "F231 Filter Cabang PPh" },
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
  const csv = async (path: string) => {
    const res = await fetch(base + `/api/v1${path}`, {
      headers: { Authorization: `Bearer ${token}`, "X-Company-Id": companyId },
    });
    return { status: res.status, text: await res.text() };
  };
  return { token, companyId, bankAccountId: bank.id, acc, api, csv };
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

describe("F231: filter cabang pada laporan PPh 21/23/15/Final", async () => {
  it("memfilter rekap 1721, SPT/bupot PPh 23, PPh Final dan PPh 15 per cabang", async () => {
    const s = await setup();
    const A = (await s.api("/branches", { name: "Cabang A" })).body.id as string;
    const B = (await s.api("/branches", { name: "Cabang B" })).body.id as string;

    // PPh 23 WITHHELD: satu di A, satu di B
    const w23a = await s.api("/pph23-withholdings", {
      date: "2026-03-10", type: "WITHHELD", counterpartName: "PT Jasa A", taxObject: "Jasa Teknik",
      baseAmount: "1000000", expenseAccountId: s.acc("6200"), bankAccountId: s.bankAccountId, branchId: A,
    });
    expect(w23a.status, JSON.stringify(w23a.body)).toBe(201);
    const w23b = await s.api("/pph23-withholdings", {
      date: "2026-03-11", type: "WITHHELD", counterpartName: "PT Jasa B", taxObject: "Jasa Teknik",
      baseAmount: "2000000", expenseAccountId: s.acc("6200"), bankAccountId: s.bankAccountId, branchId: B,
    });
    expect(w23b.status, JSON.stringify(w23b.body)).toBe(201);

    // PPh Final (PPH_FINAL) di A
    const wf = await s.api("/pph-final-withholdings", {
      date: "2026-03-12", taxKind: "PPH_FINAL", type: "WITHHELD", counterpartName: "CV Final A",
      taxObject: "Jasa Konstruksi", baseAmount: "1000000", rate: "2",
      expenseAccountId: s.acc("6200"), bankAccountId: s.bankAccountId, branchId: A,
    });
    expect(wf.status, JSON.stringify(wf.body)).toBe(201);
    // PPh Final (PPH_FINAL) di B
    const wfB = await s.api("/pph-final-withholdings", {
      date: "2026-03-12", taxKind: "PPH_FINAL", type: "WITHHELD", counterpartName: "CV Final B",
      taxObject: "Jasa Konstruksi", baseAmount: "3000000", rate: "2",
      expenseAccountId: s.acc("6200"), bankAccountId: s.bankAccountId, branchId: B,
    });
    expect(wfB.status, JSON.stringify(wfB.body)).toBe(201);
    // PPh 15 di A dan B
    const w15a = await s.api("/pph-final-withholdings", {
      date: "2026-03-13", taxKind: "PPH_15", type: "WITHHELD", counterpartName: "PT Pelayaran A",
      taxObject: "PELAYARAN_DALAM_NEGERI", baseAmount: "10000000", rate: "1.8",
      expenseAccountId: s.acc("6200"), bankAccountId: s.bankAccountId, branchId: A,
    });
    expect(w15a.status, JSON.stringify(w15a.body)).toBe(201);
    const w15b = await s.api("/pph-final-withholdings", {
      date: "2026-03-14", taxKind: "PPH_15", type: "WITHHELD", counterpartName: "PT Pelayaran B",
      taxObject: "PELAYARAN_DALAM_NEGERI", baseAmount: "20000000", rate: "1.8",
      expenseAccountId: s.acc("6200"), bankAccountId: s.bankAccountId, branchId: B,
    });
    expect(w15b.status, JSON.stringify(w15b.body)).toBe(201);

    // PPh 21 bukti potong non-pegawai di A dan B
    const w21a = await s.api("/pph21-withholdings", {
      date: "2026-03-15", taxKind: "PPH_21", type: "WITHHELD", counterpartName: "Budi A",
      taxObjectCode: "21-100-02", taxObject: "Jasa", grossAmount: "1000000",
      expenseAccountId: s.acc("6200"), bankAccountId: s.bankAccountId, branchId: A,
    });
    expect(w21a.status, JSON.stringify(w21a.body)).toBe(201);
    const w21b = await s.api("/pph21-withholdings", {
      date: "2026-03-16", taxKind: "PPH_21", type: "WITHHELD", counterpartName: "Budi B",
      taxObjectCode: "21-100-02", taxObject: "Jasa", grossAmount: "2000000",
      expenseAccountId: s.acc("6200"), bankAccountId: s.bankAccountId, branchId: B,
    });
    expect(w21b.status, JSON.stringify(w21b.body)).toBe(201);

    // --- PPh 23 return & bupot
    const r23All = await s.api("/reports/pph23-return?month=2026-03");
    expect(r23All.status, JSON.stringify(r23All.body)).toBe(200);
    expect(r23All.body.rows.length).toBe(2);
    const r23A = await s.api(`/reports/pph23-return?month=2026-03&branchId=${A}`);
    expect(r23A.status, JSON.stringify(r23A.body)).toBe(200);
    expect(r23A.body.rows.length).toBe(1);
    expect(r23A.body.rows[0].counterpartName).toBe("PT Jasa A");
    expect(Number(r23A.body.totals.baseAmount)).toBe(1000000);
    expect(r23A.body.branchId).toBe(A);
    const c23 = await s.csv(`/reports/pph23-return.csv?month=2026-03&branchId=${B}`);
    expect(c23.status).toBe(200);
    expect(c23.text).toContain("PT Jasa B");
    expect(c23.text).not.toContain("PT Jasa A");

    const b23A = await s.api(`/reports/pph23-bupot?month=2026-03&branchId=${A}`);
    expect(b23A.status, JSON.stringify(b23A.body)).toBe(200);
    expect(b23A.body.rows.length).toBe(1);
    expect(b23A.body.rows[0].counterpart_name).toBe("PT Jasa A");
    expect(b23A.body.branchId).toBe(A);
    const b23c = await s.csv(`/reports/pph23-bupot.csv?month=2026-03&branchId=${B}`);
    expect(b23c.text).toContain("PT Jasa B");
    expect(b23c.text).not.toContain("PT Jasa A");

    // --- PPh Final return & bupot (branch A: CV Final A + PPh 15 A)
    const rfAll = await s.api("/reports/pph-final-return?month=2026-03");
    expect(rfAll.status, JSON.stringify(rfAll.body)).toBe(200);
    expect(rfAll.body.rows.length).toBe(4);
    const rfA = await s.api(`/reports/pph-final-return?month=2026-03&branchId=${A}`);
    expect(rfA.status, JSON.stringify(rfA.body)).toBe(200);
    expect(rfA.body.rows.every((r: any) => r.counterpartName.includes(" A"))).toBe(true);
    expect(rfA.body.rows.length).toBe(2);
    expect(rfA.body.branchId).toBe(A);
    const rfc = await s.csv(`/reports/pph-final-return.csv?month=2026-03&branchId=${B}`);
    expect(rfc.text).toContain("CV Final B");
    expect(rfc.text).not.toContain("CV Final A");

    const bfA = await s.api(`/reports/pph-final-bupot?month=2026-03&branchId=${A}`);
    expect(bfA.status, JSON.stringify(bfA.body)).toBe(200);
    expect(bfA.body.rows.length).toBe(2);
    expect(bfA.body.branchId).toBe(A);

    // --- PPh 15 return & bupot
    const r15A = await s.api(`/reports/pph15-return?month=2026-03&branchId=${A}`);
    expect(r15A.status, JSON.stringify(r15A.body)).toBe(200);
    expect(r15A.body.rows.length).toBe(1);
    expect(r15A.body.rows[0].counterpartName).toBe("PT Pelayaran A");
    expect(r15A.body.branchId).toBe(A);
    const r15c = await s.csv(`/reports/pph15-return.csv?month=2026-03&branchId=${B}`);
    expect(r15c.text).toContain("PT Pelayaran B");
    expect(r15c.text).not.toContain("PT Pelayaran A");
    const b15B = await s.api(`/reports/pph15-bupot?month=2026-03&branchId=${B}`);
    expect(b15B.status, JSON.stringify(b15B.body)).toBe(200);
    expect(b15B.body.rows.length).toBe(1);
    expect(b15B.body.branchId).toBe(B);

    // --- Rekap 1721 (hanya bukti potong yang difilter)
    const recAll = await s.api("/reports/pph21-1721-recap?year=2026");
    expect(recAll.status, JSON.stringify(recAll.body)).toBe(200);
    expect(recAll.body.rows.length).toBe(2);
    const recA = await s.api(`/reports/pph21-1721-recap?year=2026&branchId=${A}`);
    expect(recA.status, JSON.stringify(recA.body)).toBe(200);
    expect(recA.body.rows.length).toBe(1);
    expect(recA.body.rows[0].name).toBe("Budi A");
    expect(recA.body.branchId).toBe(A);
    const recCsv = await s.csv(`/reports/pph21-1721-recap.csv?year=2026&branchId=${B}`);
    expect(recCsv.text).toContain("Budi B");
    expect(recCsv.text).not.toContain("Budi A");

    // --- branchId invalid ditolak 400 di semua laporan
    for (const path of [
      "/reports/pph23-return?month=2026-03&branchId=zzz",
      "/reports/pph23-bupot?month=2026-03&branchId=zzz",
      "/reports/pph-final-return?month=2026-03&branchId=zzz",
      "/reports/pph-final-bupot?month=2026-03&branchId=zzz",
      "/reports/pph15-return?month=2026-03&branchId=zzz",
      "/reports/pph15-bupot?month=2026-03&branchId=zzz",
      "/reports/pph21-1721-recap?year=2026&branchId=zzz",
    ]) {
      const bad = await s.api(path);
      expect(bad.status, path).toBe(400);
    }
  });
});
