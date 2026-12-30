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

async function setup() {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f236${randomUUID()}@example.com`, password: "secret123", companyName: "F236 Cetak Bupot" },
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

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0, "127.0.0.1");
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});

afterAll(async () => {
  if (app) await app.close();
});

describe("F236: cetak Bukti Potong PPh 21 (1721-A1)", () => {
  it("membuat template PPH21_BUPOT dan mencetak 1721-A1 pegawai dengan variabel pajak", async () => {
    const s = await setup();
    const emp = await s.api("/employees", {
      name: "Ani Tetap", baseSalary: "10000000", allowance: "0", ptkpStatus: "TK/0",
      npwp: "012345678901234", address: "Jl. Pajak 1", idNumber: "3171000000000001", position: "Staf",
    });
    expect(emp.status, JSON.stringify(emp.body)).toBe(201);
    for (const p of ["2026-01", "2026-02", "2026-03"]) {
      const pr = await s.api("/payrolls", {
        employeeId: emp.body.id, date: `${p}-28`, period: p, bankAccountId: s.bankAccountId, calculation: "ANNUAL",
      });
      expect(pr.status, JSON.stringify(pr.body)).toBe(201);
    }
    const t = await s.api("/print-templates", {
      docType: "PPH21_BUPOT", name: "Bupot 1721-A1",
      layout: [{
        type: "TEXT", placement: "HEADER",
        text: "{{bupot_year}}|{{employee_name}}|{{employee_npwp}}|{{employee_nik}}|{{ptkp_status}}|{{months_count}}|{{gross}}|{{ptkp}}|{{pkp}}|{{tax_withheld}}|{{tax_annual}}",
      }],
    });
    expect(t.status, JSON.stringify(t.body)).toBe(201);
    expect(t.body.docType).toBe("PPH21_BUPOT");

    const r = await call(`/api/v1/print/PPH21_BUPOT/${emp.body.id}:2026?templateId=${t.body.id}`, { token: s.token, companyId: s.companyId });
    expect(r.status, r.text.slice(0, 300)).toBe(200);
    expect(r.text).toContain("BUKTI POTONG PPh 21");
    expect(r.text).toContain("1721-A1/2026/012345678901234");
    expect(r.text).toContain("Ani Tetap");
    expect(r.text).toContain("2026|Ani Tetap|012345678901234|3171000000000001|TK/0|3|");
    expect(r.text).toContain("Penghasilan Bruto");
    expect(r.text).toContain("Tahun Pajak");
    expect(r.text).toContain("Pegawai");

    // Tanpa :year memakai tahun berjalan; tahun tanpa payroll → 404; id invalid → 400.
    expect((await call(`/api/v1/print/PPH21_BUPOT/${emp.body.id}`, { token: s.token, companyId: s.companyId })).status).toBeGreaterThanOrEqual(200);
    expect((await call(`/api/v1/print/PPH21_BUPOT/${emp.body.id}:2024`, { token: s.token, companyId: s.companyId })).status).toBe(404);
    expect((await call(`/api/v1/print/PPH21_BUPOT/not-a-uuid:2026`, { token: s.token, companyId: s.companyId })).status).toBe(400);
    // Isolasi: perusahaan lain tak bisa mencetak pegawai ini.
    const s2 = await setup();
    expect((await call(`/api/v1/print/PPH21_BUPOT/${emp.body.id}:2026`, { token: s2.token, companyId: s2.companyId })).status).toBe(404);
  });
});
