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
    body: { email: `f194${randomUUID()}@example.com`, password: "secret123", companyName: "F194 Computed Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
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

describe("F194: kolom skrip terhitung (computed columns) pada view laporan", () => {
  it("menambah kolom hitung, referensi kolom [Nama], fungsi, filter & sort memakai kolom hitung", () => {
    const header = ["Kode", "Nama", "Qty", "Harga"];
    const rows: (string | number | null)[][] = [
      ["A", "Barang A", 2, "1500"],
      ["B", "Barang B", 5, 2000],
      ["C", "Barang C", "", 500],
    ];
    const res = applyReportViewRules(header, rows, {
      computed: [
        { label: "Total", expr: "[Qty] * [Harga]" },
        { label: "Total Bulat", expr: "round([Total] / 3)" },
      ],
      filters: [{ column: "Total", op: "gte", value: "2500" }],
      sortColumn: "Total Bulat",
      sortDir: "desc",
      columns: ["Kode", "Total", "Total Bulat"],
    });
    expect(res.header).toEqual(["Kode", "Total", "Total Bulat"]);
    expect(res.rows).toEqual([
      ["B", 10000, 3333],
      ["A", 3000, 1000],
    ]);

    const missing = () => applyReportViewRules(header, rows, { computed: [{ label: "X", expr: "[Tidak Ada] + 1" }] });
    expect(missing).toThrowError(/Unknown column in view: Tidak Ada/);
    const dup = () => applyReportViewRules(header, rows, { computed: [{ label: "Qty", expr: "1 + 1" }] });
    expect(dup).toThrowError(/Computed column label already exists: Qty/);
    const noDiv = applyReportViewRules<string | number | null>(["A"], [[4]], { computed: [{ label: "B", expr: "[A] / 0" }] });
    expect(noDiv.rows).toEqual([[4, 0]]);
  });

  it("validasi ekspresi & simpan/PATCH computedColumns", async () => {
    const s = await setup();
    const mk = (body: Record<string, unknown>) => call("/api/v1/report-views", { token: s.token, companyId: s.companyId, body });
    expect((await mk({ name: "Bad", report: "trial-balance", computedColumns: [{ label: "X", expr: "[Saldo] +" }] })).status).toBe(400);
    expect((await mk({ name: "Bad", report: "trial-balance", computedColumns: [{ label: "", expr: "1" }] })).status).toBe(400);
    expect((await mk({ name: "Bad", report: "trial-balance", computedColumns: [{ label: "X", expr: "" }] })).status).toBe(400);
    expect((await mk({ name: "Bad", report: "trial-balance", computedColumns: [{ label: "X", expr: "1" }, { label: "X", expr: "2" }] })).status).toBe(400);
    expect((await mk({ name: "Bad", report: "trial-balance", computedColumns: "nope" })).status).toBe(400);

    const ok = await mk({
      name: "Saldo x2", report: "trial-balance",
      computedColumns: [{ label: "Dobel", expr: "[Saldo] * 2" }],
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.computedColumns).toEqual([{ label: "Dobel", expr: "[Saldo] * 2" }]);

    const upd = await call(`/api/v1/report-views/${ok.body.id}`, {
      token: s.token, companyId: s.companyId, method: "PATCH",
      body: { computedColumns: [{ label: "Setengah", expr: "round([Saldo] / 2)" }] },
    });
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body.computedColumns).toEqual([{ label: "Setengah", expr: "round([Saldo] / 2)" }]);

    const keep = await call(`/api/v1/report-views/${ok.body.id}`, {
      token: s.token, companyId: s.companyId, method: "PATCH", body: { name: "Setengah Saldo" },
    });
    expect(keep.status).toBe(200);
    expect(keep.body.computedColumns).toEqual([{ label: "Setengah", expr: "round([Saldo] / 2)" }]);
  });

  it("export CSV memuat kolom skrip terhitung dan bisa difilter", async () => {
    const s = await setup();
    const view = await call("/api/v1/report-views", {
      token: s.token, companyId: s.companyId,
      body: {
        name: "Saldo Plus", report: "trial-balance",
        columns: ["Kode Akun", "Nama Akun", "Saldo", "Dobel Plus"],
        computedColumns: [{ label: "Dobel Plus", expr: "[Saldo] * 2 + 1000" }],
        filters: [{ column: "Kode Akun", op: "eq", value: "1100" }],
      },
    });
    expect(view.status, JSON.stringify(view.body)).toBe(201);
    const csv = await call(`/api/v1/reports/export?report=trial-balance&asOf=2026-12-31&view=${view.body.id}`, {
      token: s.token, companyId: s.companyId,
    });
    expect(csv.status, csv.text).toBe(200);
    const lines = csv.text.trim().split(/\r?\n/);
    expect(lines[0]).toBe("Kode Akun,Nama Akun,Saldo,Dobel Plus");
    expect(lines.length).toBe(2);
    expect(lines[1].startsWith("1100,")).toBe(true);
    const last = Number(lines[1].split(",").pop());
    expect(Number.isFinite(last)).toBe(true);
    expect(last).toBeGreaterThanOrEqual(1000);

    const bad = await call("/api/v1/report-views", {
      token: s.token, companyId: s.companyId,
      body: { name: "Bad Ref", report: "trial-balance", computedColumns: [{ label: "X", expr: "[Kolom Hantu] + 1" }] },
    });
    expect(bad.status).toBe(201);
    const badCsv = await call(`/api/v1/reports/export?report=trial-balance&asOf=2026-12-31&view=${bad.body.id}`, {
      token: s.token, companyId: s.companyId,
    });
    expect(badCsv.status).toBe(400);
    expect(badCsv.text).toContain("Unknown column in view: Kolom Hantu");
  });
});
