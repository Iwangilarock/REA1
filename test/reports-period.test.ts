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
  try { body = JSON.parse(text); } catch { /* csv */ }
  return { status: res.status, body, text, headers: res.headers };
}

async function setup() {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `u${randomUUID()}@example.com`, password: "secret123", companyName: "Periode Co" },
  });
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const accounts = await call("/api/v1/accounts", { token, companyId });
  const list = accounts.body.data as { id: string; code: string }[];
  const acc = (code: string) => list.find((a) => a.code === code)!.id;
  const j = async (date: string, lines: { accountId: string; debit?: string; credit?: string }[]) => {
    const r = await call("/api/v1/journals", { token, companyId, body: { date, lines } });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body;
  };
  return { token, companyId, acc, j };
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

describe("trial-balance asOf", () => {
  it("cuts journals after asOf", async () => {
    const s = await setup();
    await s.j("2026-01-10", [{ accountId: s.acc("1100"), debit: "100" }, { accountId: s.acc("4100"), credit: "100" }]);
    await s.j("2026-03-10", [{ accountId: s.acc("1100"), debit: "50" }, { accountId: s.acc("4100"), credit: "50" }]);
    const jan = await call("/api/v1/reports/trial-balance?asOf=2026-01-31", { token: s.token, companyId: s.companyId });
    expect(jan.status).toBe(200);
    expect(jan.body.asOf).toBe("2026-01-31");
    const cash = jan.body.lines.find((l: any) => l.code === "1100");
    expect(cash.balance).toBe("100.0000");
    const mar = await call("/api/v1/reports/trial-balance?asOf=2026-03-31", { token: s.token, companyId: s.companyId });
    expect(mar.body.lines.find((l: any) => l.code === "1100").balance).toBe("150.0000");
  });

  it("without asOf returns all journals", async () => {
    const s = await setup();
    await s.j("2026-01-10", [{ accountId: s.acc("1100"), debit: "100" }, { accountId: s.acc("4100"), credit: "100" }]);
    await s.j("2026-03-10", [{ accountId: s.acc("1100"), debit: "50" }, { accountId: s.acc("4100"), credit: "50" }]);
    const all = await call("/api/v1/reports/trial-balance", { token: s.token, companyId: s.companyId });
    expect(all.body.asOf).toBeNull();
    expect(all.body.lines.find((l: any) => l.code === "1100").balance).toBe("150.0000");
  });

  it("rejects invalid date", async () => {
    const s = await setup();
    const r = await call("/api/v1/reports/trial-balance?asOf=2026-13-45", { token: s.token, companyId: s.companyId });
    expect(r.status).toBe(400);
    expect(r.body.message).toBe("Invalid date");
  });
});

describe("balance-sheet asOf", () => {
  it("computes balances and retained earnings up to asOf", async () => {
    const s = await setup();
    await s.j("2026-01-05", [{ accountId: s.acc("1100"), debit: "1000" }, { accountId: s.acc("3100"), credit: "1000" }]);
    await s.j("2026-01-20", [{ accountId: s.acc("6100"), debit: "200" }, { accountId: s.acc("1100"), credit: "200" }]);
    await s.j("2026-02-15", [{ accountId: s.acc("1100"), debit: "500" }, { accountId: s.acc("4100"), credit: "500" }]);
    const bs = await call("/api/v1/reports/balance-sheet?asOf=2026-01-31", { token: s.token, companyId: s.companyId });
    expect(bs.status).toBe(200);
    expect(bs.body.asOf).toBe("2026-01-31");
    expect(bs.body.assets).toBe("800.0000");
    expect(bs.body.equity).toBe("1000.0000");
    expect(bs.body.retainedEarnings).toBe("-200.0000");
    expect(bs.body.balanced).toBe(true);
  });

  it("without asOf matches unfiltered result", async () => {
    const s = await setup();
    await s.j("2026-01-05", [{ accountId: s.acc("1100"), debit: "1000" }, { accountId: s.acc("3100"), credit: "1000" }]);
    const bs = await call("/api/v1/reports/balance-sheet", { token: s.token, companyId: s.companyId });
    expect(bs.body.asOf).toBeNull();
    expect(bs.body.assets).toBe("1000.0000");
    expect(bs.body.balanced).toBe(true);
  });

  it("rejects invalid asOf", async () => {
    const s = await setup();
    const r = await call("/api/v1/reports/balance-sheet?asOf=bad", { token: s.token, companyId: s.companyId });
    expect(r.status).toBe(400);
    expect(r.body.message).toBe("Invalid date");
  });
});

describe("income-statement period", () => {
  it("only includes movement inside from/to", async () => {
    const s = await setup();
    await s.j("2026-01-10", [{ accountId: s.acc("1100"), debit: "100" }, { accountId: s.acc("4100"), credit: "100" }]);
    await s.j("2026-02-10", [{ accountId: s.acc("1100"), debit: "400" }, { accountId: s.acc("4100"), credit: "400" }]);
    await s.j("2026-02-15", [{ accountId: s.acc("6100"), debit: "150" }, { accountId: s.acc("1100"), credit: "150" }]);
    await s.j("2026-03-10", [{ accountId: s.acc("1100"), debit: "900" }, { accountId: s.acc("4100"), credit: "900" }]);
    const r = await call("/api/v1/reports/income-statement?from=2026-02-01&to=2026-02-28", { token: s.token, companyId: s.companyId });
    expect(r.status).toBe(200);
    expect(r.body.from).toBe("2026-02-01");
    expect(r.body.to).toBe("2026-02-28");
    expect(r.body.revenue).toBe("400.0000");
    expect(r.body.expense).toBe("150.0000");
    expect(r.body.netIncome).toBe("250.0000");
  });

  it("from > to returns empty result", async () => {
    const s = await setup();
    await s.j("2026-02-10", [{ accountId: s.acc("1100"), debit: "400" }, { accountId: s.acc("4100"), credit: "400" }]);
    const r = await call("/api/v1/reports/income-statement?from=2026-03-01&to=2026-01-01", { token: s.token, companyId: s.companyId });
    expect(r.status).toBe(200);
    expect(r.body.revenue).toBe("0.0000");
    expect(r.body.netIncome).toBe("0.0000");
  });

  it("without params = all", async () => {
    const s = await setup();
    await s.j("2026-01-10", [{ accountId: s.acc("1100"), debit: "100" }, { accountId: s.acc("4100"), credit: "100" }]);
    await s.j("2026-03-10", [{ accountId: s.acc("1100"), debit: "900" }, { accountId: s.acc("4100"), credit: "900" }]);
    const r = await call("/api/v1/reports/income-statement", { token: s.token, companyId: s.companyId });
    expect(r.body.from).toBeNull();
    expect(r.body.to).toBeNull();
    expect(r.body.revenue).toBe("1000.0000");
  });
});

describe("export CSV", () => {
  it("income-statement csv headers and rows", async () => {
    const s = await setup();
    await s.j("2026-02-10", [{ accountId: s.acc("1100"), debit: "400" }, { accountId: s.acc("4100"), credit: "400" }]);
    const r = await call("/api/v1/reports/export?report=income-statement&from=2026-02-01&to=2026-02-28", { token: s.token, companyId: s.companyId });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/csv");
    expect(r.headers.get("content-disposition")).toBe('attachment; filename="income-statement-2026-02-01-2026-02-28.csv"');
    const lines = r.text.trim().split("\r\n");
    expect(lines[0]).toBe("Kelompok,Kode Akun,Nama Akun,Saldo");
    expect(lines.some((l) => l === "REVENUE,4100,Pendapatan Penjualan,-400.0000")).toBe(true);
    expect(lines[lines.length - 1]).toBe("TOTAL,,Laba Bersih,400.0000");
  });

  it("trial-balance csv rows", async () => {
    const s = await setup();
    await s.j("2026-01-10", [{ accountId: s.acc("1100"), debit: "100" }, { accountId: s.acc("4100"), credit: "100" }]);
    const r = await call("/api/v1/reports/export?report=trial-balance", { token: s.token, companyId: s.companyId });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-disposition")).toBe('attachment; filename="trial-balance.csv"');
    const lines = r.text.trim().split("\r\n");
    expect(lines[0]).toBe("Kode Akun,Nama Akun,Tipe,Debit,Kredit,Saldo");
    expect(lines.some((l) => l.startsWith("1100,"))).toBe(true);
  });

  it("cogs csv rows", async () => {
    const s = await setup();
    await s.j("2026-01-10", [{ accountId: s.acc("1100"), debit: "100" }, { accountId: s.acc("4100"), credit: "100" }]);
    const r = await call("/api/v1/reports/export?report=cogs&from=2026-01-01&to=2026-01-31", { token: s.token, companyId: s.companyId });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-disposition")).toBe('attachment; filename="cogs-2026-01-01-2026-01-31.csv"');
    const lines = r.text.trim().split("\r\n");
    expect(lines[0]).toBe("Komponen,Jumlah");
    expect(lines).toContain("Pendapatan,100.0000");
    expect(lines).toContain("HPP Formula,0.0000");
  });

  it("cash-flow-detail csv flattens categories and items", async () => {
    const s = await setup();
    await s.j("2026-01-10", [{ accountId: s.acc("1100"), debit: "500" }, { accountId: s.acc("4100"), credit: "500" }]);
    const r = await call("/api/v1/reports/export?report=cash-flow-detail&from=2026-01-01&to=2026-01-31", { token: s.token, companyId: s.companyId });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-disposition")).toBe('attachment; filename="cash-flow-detail-2026-01-01-2026-01-31.csv"');
    const lines = r.text.trim().split("\r\n");
    expect(lines[0]).toBe("Kategori,Akun,Masuk,Keluar,Bersih,Jumlah Transaksi");
    expect(lines).toContain("operating,TOTAL,500.0000,0.0000,500.0000,");
    expect(lines).toContain("operating,4100 Pendapatan Penjualan,500.0000,0.0000,500.0000,1");
  });

  it("escapes commas and quotes in account name", async () => {
    const s = await setup();
    const a = await call("/api/v1/accounts", {
      token: s.token, companyId: s.companyId,
      body: { code: "6999", name: 'Beban, Lain "X"', type: "EXPENSE" },
    });
    expect(a.status).toBe(201);
    await s.j("2026-01-10", [{ accountId: a.body.id, debit: "25" }, { accountId: s.acc("1100"), credit: "25" }]);
    const r = await call("/api/v1/reports/export?report=trial-balance", { token: s.token, companyId: s.companyId });
    expect(r.status).toBe(200);
    expect(r.text).toContain('6999,"Beban, Lain ""X""",EXPENSE,25.0000,0.0000,25.0000');
  });

  it("unknown report returns 400 Unknown report", async () => {
    const s = await setup();
    const r = await call("/api/v1/reports/export?report=nope", { token: s.token, companyId: s.companyId });
    expect(r.status).toBe(400);
    expect(r.body.message).toBe("Unknown report");
  });

  it("invalid date in export returns Invalid date", async () => {
    const s = await setup();
    const r = await call("/api/v1/reports/export?report=income-statement&from=xxx&to=2026-01-01", { token: s.token, companyId: s.companyId });
    expect(r.status).toBe(400);
    expect(r.body.message).toBe("Invalid date");
  });

  it("export numbers match JSON endpoint", async () => {
    const s = await setup();
    await s.j("2026-02-10", [{ accountId: s.acc("1100"), debit: "400" }, { accountId: s.acc("4100"), credit: "400" }]);
    await s.j("2026-02-15", [{ accountId: s.acc("6100"), debit: "150" }, { accountId: s.acc("1100"), credit: "150" }]);
    const json = await call("/api/v1/reports/income-statement?from=2026-02-01&to=2026-02-28", { token: s.token, companyId: s.companyId });
    const csv = await call("/api/v1/reports/export?report=income-statement&from=2026-02-01&to=2026-02-28", { token: s.token, companyId: s.companyId });
    expect(csv.text).toContain(`TOTAL,,Laba Bersih,${json.body.netIncome}`);
    expect(csv.text).toContain(`TOTAL,,Pendapatan,${json.body.revenue}`);
    expect(csv.text).toContain(`TOTAL,,Beban,${json.body.expense}`);
  });
});
