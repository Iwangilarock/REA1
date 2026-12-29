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
    body: { email: `f193${randomUUID()}@example.com`, password: "secret123", companyName: "F193 Between OR Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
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

describe("F193: filter rentang (between) & gabungan OR pada view laporan", () => {
  it("between numerik, antara tanggal lintas format, dan mode OR", () => {
    const header = ["Kode", "Nama", "Saldo"];
    const rows: (string | number | null)[][] = [
      ["1100", "Kas", 100],
      ["4100", "Pendapatan", -250],
      ["1200", "Bank", 40],
      ["9999", "Tanpa Saldo", ""],
    ];
    const numeric = applyReportViewRules(header, rows, {
      filters: [{ column: "Saldo", op: "between", value: "0", value2: "100" }],
    });
    expect(numeric.rows.map((r) => r[0])).toEqual(["1100", "1200"]);

    const orMode = applyReportViewRules(header, rows, {
      filters: [
        { column: "Kode", op: "eq", value: "4100" },
        { column: "Nama", op: "contains", value: "kas" },
      ],
      filtersMatch: "any",
    });
    expect(orMode.rows.map((r) => r[0])).toEqual(["1100", "4100"]);

    const andMode = applyReportViewRules(header, rows, {
      filters: [
        { column: "Kode", op: "eq", value: "4100" },
        { column: "Nama", op: "contains", value: "kas" },
      ],
      filtersMatch: "all",
    });
    expect(andMode.rows).toEqual([]);

    const dateHeader = ["Tanggal", "Nama"];
    const dateRows: (string | number | null)[][] = [
      ["2026-01-05", "A"],
      ["2026-01-20", "B"],
      ["2026-02-02", "C"],
      ["05/01/2026", "D"],
      ["", "E"],
    ];
    const dateRange = applyReportViewRules(dateHeader, dateRows, {
      filters: [{ column: "Tanggal", op: "between", value: "2026-01-01", value2: "2026-01-31" }],
    });
    expect(dateRange.rows.map((r) => r[1])).toEqual(["A", "B", "D"]);
  });

  it("validasi between & filtersMatch, PATCH menyimpan rules", async () => {
    const s = await setup();
    const mkStatus = async (body: Record<string, unknown>) =>
      (await call("/api/v1/report-views", { token: s.token, companyId: s.companyId, body })).status;
    expect(await mkStatus({ name: "A", report: "trial-balance", filtersMatch: "xor" })).toBe(400);
    expect(await mkStatus({
      name: "A", report: "trial-balance",
      filters: [{ column: "Saldo", op: "between", value: "10" }],
    })).toBe(400);
    expect(await mkStatus({
      name: "A", report: "trial-balance",
      filters: [{ column: "Saldo", op: "between", value: "100", value2: "10" }],
    })).toBe(400);

    const split = await call("/api/v1/report-views", {
      token: s.token, companyId: s.companyId,
      body: {
        name: "Rentang Saldo", report: "trial-balance",
        filters: [{ column: "Saldo", op: "between", value: "-500..500" }],
        filtersMatch: "any",
      },
    });
    expect(split.status, JSON.stringify(split.body)).toBe(201);
    expect(split.body.filters).toEqual([{ column: "Saldo", op: "between", value: "-500", value2: "500" }]);
    expect(split.body.filtersMatch).toBe("any");

    const upd = await call(`/api/v1/report-views/${split.body.id}`, {
      token: s.token, companyId: s.companyId, method: "PATCH",
      body: { filtersMatch: "all" },
    });
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body.filtersMatch).toBe("all");
    expect(upd.body.filters).toEqual(split.body.filters);
  });

  it("export CSV menerapkan mode OR dan between", async () => {
    const s = await setup();
    const any = await call("/api/v1/report-views", {
      token: s.token, companyId: s.companyId,
      body: {
        name: "Kas atau Pendapatan", report: "trial-balance",
        columns: ["Kode Akun", "Nama Akun", "Saldo"],
        filters: [
          { column: "Kode Akun", op: "eq", value: "1100" },
          { column: "Kode Akun", op: "eq", value: "4100" },
        ],
        filtersMatch: "any",
      },
    });
    expect(any.status, JSON.stringify(any.body)).toBe(201);
    const csv = await call(`/api/v1/reports/export?report=trial-balance&asOf=2026-12-31&view=${any.body.id}`, {
      token: s.token, companyId: s.companyId,
    });
    expect(csv.status, csv.text).toBe(200);
    const lines = csv.text.trim().split(/\r?\n/);
    expect(lines[0]).toBe("Kode Akun,Nama Akun,Saldo");
    expect(lines.some((l) => l.startsWith("1100,"))).toBe(true);
    expect(lines.some((l) => l.startsWith("4100,"))).toBe(true);

    const all = await call("/api/v1/report-views", {
      token: s.token, companyId: s.companyId,
      body: {
        name: "Dua-duanya", report: "trial-balance",
        columns: ["Kode Akun", "Nama Akun", "Saldo"],
        filters: [
          { column: "Kode Akun", op: "eq", value: "1100" },
          { column: "Kode Akun", op: "eq", value: "4100" },
        ],
        filtersMatch: "all",
      },
    });
    expect(all.status, JSON.stringify(all.body)).toBe(201);
    const csvAll = await call(`/api/v1/reports/export?report=trial-balance&asOf=2026-12-31&view=${all.body.id}`, {
      token: s.token, companyId: s.companyId,
    });
    expect(csvAll.status, csvAll.text).toBe(200);
    expect(csvAll.text.trim().split(/\r?\n/).length).toBe(1);
  });
});
