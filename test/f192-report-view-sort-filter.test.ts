import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";
import { getDb } from "../src/db.js";
import { applyReportViewRules } from "../src/ledger/report-view.service.js";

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
    body: { email: `f192${randomUUID()}@example.com`, password: "secret123", companyName: "F192 View Rule Co" },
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

describe("F192: sortir & filter baris pada view laporan", () => {
  it("applyReportViewRules memfilter, menyortir, lalu memilih kolom", () => {
    const header = ["Kode", "Nama", "Debit", "Kredit", "Saldo"];
    const rows: (string | number | null)[][] = [
      ["1100", "Kas", 100, 0, 100],
      ["4100", "Pendapatan", 0, 100, -100],
      ["1200", "Bank", 40, 0, 40],
    ];
    const filtered = applyReportViewRules(header, rows, {
      columns: ["Nama", "Saldo"],
      sortColumn: "Saldo",
      sortDir: "desc",
      filters: [{ column: "Kode", op: "contains", value: "1" }],
    });
    expect(filtered.header).toEqual(["Nama", "Saldo"]);
    expect(filtered.rows).toEqual([["Kas", 100], ["Bank", 40], ["Pendapatan", -100]]);

    const narrowed = applyReportViewRules(header, rows, {
      columns: ["Nama", "Saldo"],
      sortColumn: "Saldo",
      sortDir: "desc",
      filters: [{ column: "Kode", op: "contains", value: "12" }],
    });
    expect(narrowed.rows).toEqual([["Bank", 40]]);

    const textFilter = applyReportViewRules(header, rows, {
      columns: [],
      filters: [{ column: "Nama", op: "contains", value: "pendapatan" }],
    });
    expect(textFilter.rows).toEqual([["4100", "Pendapatan", 0, 100, -100]]);

    const gt = applyReportViewRules(header, rows, { filters: [{ column: "Saldo", op: "gt", value: "50" }] });
    expect(gt.rows.map((r) => r[0])).toEqual(["1100"]);

    const sorted = applyReportViewRules(header, rows, { sortColumn: "Nama", sortDir: "asc" });
    expect(sorted.rows.map((r) => r[0])).toEqual(["1200", "1100", "4100"]);

    expect(() => applyReportViewRules(header, rows, { filters: [{ column: "X", op: "eq", value: "1" }] })).toThrow(/Unknown column/);
    expect(() => applyReportViewRules(header, rows, { sortColumn: "X" })).toThrow(/Unknown column/);
  });

  it("validasi view: sortDir, filters, op tak dikenal, dan PATCH menyimpan aturan", async () => {
    const s = await setup();
    expect((await call("/api/v1/report-views", {
      token: s.token, companyId: s.companyId,
      body: { name: "A", report: "trial-balance", sortDir: "sideways" },
    })).status).toBe(400);
    expect((await call("/api/v1/report-views", {
      token: s.token, companyId: s.companyId,
      body: { name: "A", report: "trial-balance", sortColumn: 123 },
    })).status).toBe(400);
    expect((await call("/api/v1/report-views", {
      token: s.token, companyId: s.companyId,
      body: { name: "A", report: "trial-balance", filters: "Saldo>0" },
    })).status).toBe(400);
    expect((await call("/api/v1/report-views", {
      token: s.token, companyId: s.companyId,
      body: { name: "A", report: "trial-balance", filters: [{ column: "Saldo", op: "between", value: "1" }] },
    })).status).toBe(400);
    expect((await call("/api/v1/report-views", {
      token: s.token, companyId: s.companyId,
      body: { name: "A", report: "trial-balance", filters: [{ column: "", op: "eq", value: "1" }] },
    })).status).toBe(400);
    expect((await call("/api/v1/report-views", {
      token: s.token, companyId: s.companyId,
      body: { name: "A", report: "trial-balance", filters: [{ column: "Saldo", op: "gt" }] },
    })).status).toBe(400);

    const mk = await call("/api/v1/report-views", {
      token: s.token, companyId: s.companyId,
      body: {
        name: "Akun Kas", report: "trial-balance",
        columns: ["Kode Akun", "Nama Akun", "Saldo"],
        sortColumn: "Saldo", sortDir: "desc",
        filters: [{ column: "Kode Akun", op: "eq", value: "1100" }],
      },
    });
    expect(mk.status, JSON.stringify(mk.body)).toBe(201);
    expect(mk.body.sortColumn).toBe("Saldo");
    expect(mk.body.sortDir).toBe("desc");
    expect(mk.body.filters).toEqual([{ column: "Kode Akun", op: "eq", value: "1100" }]);

    const upd = await call(`/api/v1/report-views/${mk.body.id}`, {
      token: s.token, companyId: s.companyId, method: "PATCH",
      body: { sortColumn: "Nama Akun", sortDir: "asc", filters: [] },
    });
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body.sortColumn).toBe("Nama Akun");
    expect(upd.body.sortDir).toBe("asc");
    expect(upd.body.filters).toEqual([]);
  });

  it("export CSV menerapkan filter, sort, kolom; kolom aturan tak dikenal → 400", async () => {
    const s = await setup();
    const mk = await call("/api/v1/report-views", {
      token: s.token, companyId: s.companyId,
      body: {
        name: "Kas Saja", report: "trial-balance",
        columns: ["Kode Akun", "Nama Akun", "Saldo"],
        sortColumn: "Saldo", sortDir: "desc",
        filters: [{ column: "Kode Akun", op: "eq", value: "1100" }],
      },
    });
    expect(mk.status, JSON.stringify(mk.body)).toBe(201);

    const csv = await call(`/api/v1/reports/export?report=trial-balance&asOf=2026-12-31&view=${mk.body.id}`, {
      token: s.token, companyId: s.companyId,
    });
    expect(csv.status, csv.text).toBe(200);
    const lines = csv.text.trim().split(/\r?\n/);
    expect(lines[0]).toBe("Kode Akun,Nama Akun,Saldo");
    expect(lines.length).toBe(2);
    expect(lines[1].startsWith("1100,")).toBe(true);

    const badFilter = await call("/api/v1/report-views", {
      token: s.token, companyId: s.companyId,
      body: { name: "Filter Salah", report: "trial-balance", filters: [{ column: "Tidak Ada", op: "eq", value: "1" }] },
    });
    expect(badFilter.status).toBe(201);
    expect((await call(`/api/v1/reports/export?report=trial-balance&view=${badFilter.body.id}`, {
      token: s.token, companyId: s.companyId,
    })).status).toBe(400);

    const badSort = await call("/api/v1/report-views", {
      token: s.token, companyId: s.companyId,
      body: { name: "Sort Salah", report: "trial-balance", sortColumn: "Tidak Ada" },
    });
    expect(badSort.status).toBe(201);
    expect((await call(`/api/v1/reports/export?report=trial-balance&view=${badSort.body.id}`, {
      token: s.token, companyId: s.companyId,
    })).status).toBe(400);
  });
});
