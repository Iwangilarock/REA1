import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";
import { getDb } from "../src/db.js";
import { applyReportView } from "../src/ledger/report-view.service.js";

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
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body, text };
}

async function setup() {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f191${randomUUID()}@example.com`, password: "secret123", companyName: "F191 Report View Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const banks = await call("/api/v1/bank-accounts", { token, companyId });
  const bank = (banks.body.data as { id: string; kind: string }[]).find((b) => b.kind === "BANK")!.id;
  const rc = await call("/api/v1/cash-receipts", {
    token, companyId,
    body: { bankAccountId: bank, date: "2026-03-10", amount: "250", contraAccountCode: "4100", memo: "Pendapatan" },
  });
  expect(rc.status, JSON.stringify(rc.body)).toBe(201);
  return { token, companyId };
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

describe("F191: kustomisasi kolom laporan (report views)", () => {
  it("applyReportView memilih, mengurutkan ulang kolom dan menolak kolom tak dikenal", () => {
    const header = ["Kode", "Nama", "Debit", "Kredit"];
    const rows = [["1100", "Kas", 100, 0], ["4100", "Pendapatan", 0, 100]];
    const applied = applyReportView(header, rows, ["Nama", "Kredit"]);
    expect(applied.header).toEqual(["Nama", "Kredit"]);
    expect(applied.rows).toEqual([["Kas", 0], ["Pendapatan", 100]]);
    expect(applyReportView(header, rows, []).header).toEqual(header);
    expect(() => applyReportView(header, rows, ["Tidak Ada"])).toThrow(/Unknown column/);
  });

  it("CRUD view: simpan, duplikat 409, validasi, list, update, hapus, 404", async () => {
    const s = await setup();
    const mk = await call("/api/v1/report-views", {
      token: s.token, companyId: s.companyId,
      body: { name: "Neraca Ringkas", report: "trial-balance", columns: ["Saldo", "Kode Akun", "Nama Akun"] },
    });
    expect(mk.status, JSON.stringify(mk.body)).toBe(201);
    expect(mk.body.columns).toEqual(["Saldo", "Kode Akun", "Nama Akun"]);
    expect(mk.body.report).toBe("trial-balance");
    const id = mk.body.id as string;

    const dup = await call("/api/v1/report-views", {
      token: s.token, companyId: s.companyId,
      body: { name: "Neraca Ringkas", report: "trial-balance", columns: [] },
    });
    expect(dup.status).toBe(409);

    expect((await call("/api/v1/report-views", { token: s.token, companyId: s.companyId, body: { report: "trial-balance" } })).status).toBe(400);
    expect((await call("/api/v1/report-views", { token: s.token, companyId: s.companyId, body: { name: "X", report: "Bad Report" } })).status).toBe(400);
    expect((await call("/api/v1/report-views", { token: s.token, companyId: s.companyId, body: { name: "X", report: "trial-balance", columns: "Saldo" } })).status).toBe(400);
    expect((await call("/api/v1/report-views", { token: s.token, companyId: s.companyId, body: { name: "X", report: "trial-balance", columns: ["Saldo", "Saldo"] } })).status).toBe(400);

    const list = await call("/api/v1/report-views?report=trial-balance", { token: s.token, companyId: s.companyId });
    expect(list.status).toBe(200);
    expect((list.body.data as { id: string }[]).map((v) => v.id)).toContain(id);

    const upd = await call(`/api/v1/report-views/${id}`, {
      token: s.token, companyId: s.companyId, method: "PATCH", body: { columns: ["Debit", "Kredit"] },
    });
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body.columns).toEqual(["Debit", "Kredit"]);
    expect(upd.body.name).toBe("Neraca Ringkas");

    const del = await call(`/api/v1/report-views/${id}`, { token: s.token, companyId: s.companyId, method: "DELETE" });
    expect(del.status).toBe(200);
    expect((await call(`/api/v1/report-views/${id}`, { token: s.token, companyId: s.companyId })).status).toBe(404);
  });

  it("export CSV memakai view: urutan & subset kolom, validasi laporan beda dan kolom tak dikenal", async () => {
    const s = await setup();
    const mk = await call("/api/v1/report-views", {
      token: s.token, companyId: s.companyId,
      body: { name: "TB Ringkas", report: "trial-balance", columns: ["Saldo", "Kode Akun", "Nama Akun"] },
    });
    expect(mk.status, JSON.stringify(mk.body)).toBe(201);
    const id = mk.body.id as string;

    const csv = await call(`/api/v1/reports/export?report=trial-balance&asOf=2026-12-31&view=${id}`, {
      token: s.token, companyId: s.companyId,
    });
    expect(csv.status, csv.text).toBe(200);
    const lines = csv.text.trim().split(/\r?\n/);
    expect(lines[0]).toBe("Saldo,Kode Akun,Nama Akun");
    expect(lines.length).toBeGreaterThan(1);

    const plain = await call("/api/v1/reports/export?report=trial-balance&asOf=2026-12-31", {
      token: s.token, companyId: s.companyId,
    });
    expect(plain.status).toBe(200);
    expect(plain.text.trim().split(/\r?\n/)[0]).toBe("Kode Akun,Nama Akun,Tipe,Debit,Kredit,Saldo");

    const mismatch = await call(`/api/v1/reports/export?report=balance-sheet&view=${id}`, {
      token: s.token, companyId: s.companyId,
    });
    expect(mismatch.status).toBe(400);

    const bad = await call("/api/v1/report-views", {
      token: s.token, companyId: s.companyId,
      body: { name: "Kolom Salah", report: "trial-balance", columns: ["Tidak Ada"] },
    });
    expect(bad.status).toBe(201);
    const badCsv = await call(`/api/v1/reports/export?report=trial-balance&view=${bad.body.id}`, {
      token: s.token, companyId: s.companyId,
    });
    expect(badCsv.status).toBe(400);
  });
});
