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
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body, text };
}

interface Ctx {
  token: string;
  companyId: string;
  bankAccountId: string;
  api: (path: string, body?: unknown, method?: string) => Promise<{ status: number; body: any; text: string }>;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f233${randomUUID()}@example.com`, password: "secret123", companyName: "F233 Rincian 1721-A1" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const banks = await call("/api/v1/bank-accounts", { token, companyId });
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!;
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, { token, companyId, body, method: method ?? (body !== undefined ? "POST" : "GET") });
  return { token, companyId, bankAccountId: bank.id, api };
}

async function makeEmployee(s: Ctx, name: string, npwp: string) {
  const r = await s.api("/employees", {
    name, baseSalary: "10000000", allowance: "0", ptkpStatus: "TK/0", npwp,
    address: "Jl. Pajak 1", idNumber: "3171000000000001",
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string };
}

async function makePayroll(s: Ctx, employeeId: string, period: string) {
  const r = await s.api("/payrolls", {
    employeeId, date: `${period}-28`, period, bankAccountId: s.bankAccountId, calculation: "ANNUAL",
  });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as Record<string, any>;
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0, "127.0.0.1");
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  if (app) await app.close();
});

describe("F233: Rincian Formulir 1721-A1 per pegawai", () => {
  it("merinci identitas, bulanan, ringkasan tahunan, dan CSV; menolak input/entitas tidak valid", async () => {
    const s = await setup();
    const ani = await makeEmployee(s, "Ani Tetap", "012345678901234");
    const budi = await makeEmployee(s, "Budi Tetap", "012345678901239");
    const jan = await makePayroll(s, ani.id, "2026-01");
    const feb = await makePayroll(s, ani.id, "2026-02");
    const mar = await makePayroll(s, ani.id, "2026-03");
    await makePayroll(s, budi.id, "2026-01");
    await makePayroll(s, ani.id, "2025-12"); // tahun lain tidak ikut

    // VOID tidak ikut rincian.
    const voided = await makePayroll(s, ani.id, "2026-04");
    const v = await s.api(`/payrolls/${voided.id}/void`, {});
    expect(v.status, JSON.stringify(v.body)).toBe(201);

    const r = await s.api(`/reports/pph21-1721-a1/${ani.id}?year=2026`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.form).toBe("1721-A1");
    expect(r.body.year).toBe("2026");
    expect(r.body.employee.name).toBe("Ani Tetap");
    expect(r.body.employee.npwp).toBe("012345678901234");
    expect(r.body.employee.ptkp_status).toBe("TK/0");
    expect(r.body.employee.address).toBe("Jl. Pajak 1");
    expect(r.body.months.map((m: any) => m.period)).toEqual(["2026-01", "2026-02", "2026-03"]);
    expect(r.body.months[0].month).toBe(1);
    expect(r.body.months[0].number).toBe(jan.number);

    const sum = (rows: any[], k: string) => rows.reduce((a, x) => a + Number(x[k]), 0);
    expect(Number(r.body.summary.gross)).toBeCloseTo(
      Number(jan.gross) + Number(feb.gross) + Number(mar.gross), 2);
    expect(Number(r.body.summary.tax_withheld)).toBeCloseTo(
      Number(jan.pph21) + Number(feb.pph21) + Number(mar.pph21), 2);
    expect(r.body.summary.months).toBe(3);
    expect(Number(r.body.summary.pkp)).toBeGreaterThanOrEqual(0);
    expect(Number(r.body.summary.biaya_jabatan)).toBeGreaterThan(0);
    expect(r.body.summary.tax_difference).toBeDefined();
    expect(Number(sum(r.body.months, "gross"))).toBeCloseTo(Number(r.body.summary.gross), 2);

    // CSV: header + baris ringkasan + tabel bulanan.
    const c = await s.api(`/reports/pph21-1721-a1/${ani.id}/csv?year=2026`);
    expect(c.status, c.text).toBe(200);
    expect(c.text).toContain("Formulir,Tahun Pajak,NPWP Pemberi Kerja");
    expect(c.text).toContain("Ani Tetap");
    expect(c.text).toContain("012345678901234");
    expect(c.text).toContain("Masa,Nomor,Tanggal");
    expect(c.text).toContain("2026-03");
    expect(c.text).not.toContain("2026-04");
    expect(c.text).not.toContain("2025-12");

    // Validasi.
    expect((await s.api("/reports/pph21-1721-a1/not-a-uuid?year=2026")).status).toBe(400);
    expect((await s.api(`/reports/pph21-1721-a1/${ani.id}?year=26`)).status).toBe(400);
    expect((await s.api(`/reports/pph21-1721-a1/${randomUUID()}?year=2026`)).status).toBe(404);
    expect((await s.api(`/reports/pph21-1721-a1/${budi.id}?year=2024`)).status).toBe(404);
    expect((await s.api(`/reports/pph21-1721-a1/${budi.id}/csv?year=2024`)).status).toBe(404);

    // Isolasi perusahaan lain: pegawai perusahaan A tidak bisa dibaca perusahaan B.
    const s2 = await setup();
    expect((await s2.api(`/reports/pph21-1721-a1/${ani.id}?year=2026`)).status).toBe(404);
  });
});
