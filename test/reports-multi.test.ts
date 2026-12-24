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
  try {
    body = JSON.parse(text);
  } catch {
    /* non-json */
  }
  return { status: res.status, body, text, headers: res.headers };
}

interface Ctx {
  token: string;
  companyId: string;
  acc: (code: string) => string;
  api: (path: string, opts?: { body?: unknown; method?: string }) => Promise<{ status: number; body: any; text: string; headers: Headers }>;
  journal: (
    date: string,
    entries: { code: string; debit?: string; credit?: string; branchId?: string }[],
  ) => Promise<any>;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `m${randomUUID()}@example.com`, password: "secret123", companyName: "Multi Reports Co" },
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
  const api = (path: string, opts: { body?: unknown; method?: string } = {}) =>
    call(`/api/v1${path}`, {
      token,
      companyId,
      body: opts.body,
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    });
  const journal = async (
    date: string,
    entries: { code: string; debit?: string; credit?: string; branchId?: string }[],
  ) => {
    const r = await api("/journals", {
      body: {
        date,
        memo: "uji multi",
        lines: entries.map((e) => ({
          accountId: acc(e.code),
          debit: e.debit,
          credit: e.credit,
          branchId: e.branchId ?? null,
        })),
      },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body;
  };
  return { token, companyId, acc, api, journal };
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

async function seedJournals(s: Ctx, branchId?: string) {
  await s.journal("2026-01-15", [
    { code: "1110", debit: "1000" },
    { code: "4100", credit: "1000" },
  ]);
  await s.journal("2026-01-20", [
    { code: "5100", debit: "200" },
    { code: "1110", credit: "200" },
  ]);
  await s.journal("2026-02-10", [
    { code: "1110", debit: "2000" },
    { code: "4100", credit: "2000" },
  ]);
  await s.journal("2026-02-15", [
    { code: "5100", debit: "500" },
    { code: "1110", credit: "500" },
  ]);
  await s.journal("2026-03-05", [
    { code: "1110", debit: "3000" },
    { code: "4100", credit: "3000" },
  ]);
  await s.journal("2026-03-10", [
    { code: "5100", debit: "700" },
    { code: "1110", credit: "700" },
  ]);
  if (branchId) {
    await s.journal("2026-02-20", [
      { code: "1110", debit: "400", branchId },
      { code: "4100", credit: "400", branchId },
    ]);
  }
}

describe("multi-period reports", () => {
  it("income-statement-multi monthly columns match single-period incomeStatement", async () => {
    const s = await setup();
    await seedJournals(s);
    const r = await s.api("/reports/income-statement-multi?from=2026-01-01&to=2026-03-31");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.granularity).toBe("month");
    expect(r.body.columns.map((c: any) => c.key)).toEqual(["2026-01", "2026-02", "2026-03"]);
    expect(r.body.columns.map((c: any) => c.label)).toEqual(["Jan 2026", "Feb 2026", "Mar 2026"]);
    expect(r.body.columns[0]).toMatchObject({ from: "2026-01-01", to: "2026-01-31" });
    expect(r.body.columns[1]).toMatchObject({ from: "2026-02-01", to: "2026-02-28" });
    expect(r.body.columns[2]).toMatchObject({ from: "2026-03-01", to: "2026-03-31" });
    expect(r.body.lines.find((l: any) => l.code === "4200")).toBeUndefined();
    expect(r.body.lines.find((l: any) => l.code === "6900")).toBeUndefined();

    for (const [i, col] of r.body.columns.entries()) {
      const single = await s.api(`/reports/income-statement?from=${col.from}&to=${col.to}`);
      expect(single.status).toBe(200);
      expect(r.body.totals.revenue.values[col.key]).toBe(single.body.revenue);
      expect(r.body.totals.expense.values[col.key]).toBe(single.body.expense);
      expect(r.body.totals.netIncome.values[col.key]).toBe(single.body.netIncome);
      const revLine = r.body.lines.find((l: any) => l.code === "4100");
      const expLine = r.body.lines.find((l: any) => l.code === "5100");
      const singleRev = single.body.lines.REVENUE.find((l: any) => l.code === "4100");
      const singleExp = single.body.lines.EXPENSE.find((l: any) => l.code === "5100");
      expect(revLine.values[col.key]).toBe(singleRev.balance);
      expect(expLine.values[col.key]).toBe(singleExp.balance);
      void i;
    }
    expect(r.body.totals.revenue.total).toBe("6000.0000");
    expect(r.body.totals.expense.total).toBe("1400.0000");
    expect(r.body.totals.netIncome.total).toBe("4600.0000");
    expect(r.body.lines.find((l: any) => l.code === "4100").values).toEqual({
      "2026-01": "-1000.0000",
      "2026-02": "-2000.0000",
      "2026-03": "-3000.0000",
    });
  });

  it("groups by quarter and year", async () => {
    const s = await setup();
    await seedJournals(s);
    const q = await s.api("/reports/income-statement-multi?from=2026-01-01&to=2026-12-31&granularity=quarter");
    expect(q.status, JSON.stringify(q.body)).toBe(200);
    expect(q.body.columns.map((c: any) => c.key)).toEqual(["2026-Q1", "2026-Q2", "2026-Q3", "2026-Q4"]);
    expect(q.body.columns[0].label).toBe("Q1 2026");
    expect(q.body.totals.revenue.values["2026-Q1"]).toBe("6000.0000");
    expect(q.body.totals.revenue.values["2026-Q2"]).toBe("0.0000");
    expect(q.body.totals.netIncome.total).toBe("4600.0000");

    const y = await s.api("/reports/income-statement-multi?from=2026-01-01&to=2026-12-31&granularity=year");
    expect(y.status).toBe(200);
    expect(y.body.columns).toEqual([{ key: "2026", label: "2026", from: "2026-01-01", to: "2026-12-31" }]);
    expect(y.body.totals.revenue.total).toBe("6000.0000");
  });

  it("balance-sheet-multi computes per-column balance sheet and netWorth", async () => {
    const s = await setup();
    await seedJournals(s);
    const r = await s.api("/reports/balance-sheet-multi?from=2026-01-01&to=2026-03-31");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.columns).toEqual([
      { key: "2026-01", label: "Jan 2026", asOf: "2026-01-31" },
      { key: "2026-02", label: "Feb 2026", asOf: "2026-02-28" },
      { key: "2026-03", label: "Mar 2026", asOf: "2026-03-31" },
    ]);
    expect(r.body.totals.assets.values["2026-01"]).toBe("800.0000");
    expect(r.body.totals.assets.values["2026-02"]).toBe("2300.0000");
    expect(r.body.totals.assets.values["2026-03"]).toBe("4600.0000");
    expect(r.body.totals.netWorth.values["2026-01"]).toBe("800.0000");
    expect(r.body.totals.netWorth.values["2026-03"]).toBe("4600.0000");
    expect(r.body.totals.netWorth.total).toBeUndefined();

    const bankLine = r.body.sections.ASSET.lines.find((l: any) => l.code === "1110");
    expect(bankLine.values["2026-01"]).toBe("800.0000");
    for (const col of r.body.columns) {
      const bs = await s.api(`/reports/balance-sheet?asOf=${col.asOf}`);
      expect(bs.body.assets).toBe(r.body.totals.assets.values[col.key]);
      expect(bs.body.liabilities).toBe(r.body.totals.liabilities.values[col.key]);
    }
  });

  it("chart returns labels, keys and aligned series", async () => {
    const s = await setup();
    await seedJournals(s);
    const r = await s.api("/reports/chart?from=2026-01-01&to=2026-03-31");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.labels).toEqual(["Jan 2026", "Feb 2026", "Mar 2026"]);
    expect(r.body.keys).toEqual(["2026-01", "2026-02", "2026-03"]);
    expect(r.body.series.revenue).toEqual(["1000.0000", "2000.0000", "3000.0000"]);
    expect(r.body.series.expense).toEqual(["200.0000", "500.0000", "700.0000"]);
    expect(r.body.series.netIncome).toEqual(["800.0000", "1500.0000", "2300.0000"]);
    expect(r.body.series.netWorth).toEqual(["800.0000", "2300.0000", "4600.0000"]);
  });

  it("exports multi-period CSV reports", async () => {
    const s = await setup();
    await seedJournals(s);
    const inc = await s.api("/reports/export?report=income-statement-multi&from=2026-01-01&to=2026-03-31");
    expect(inc.status, inc.text).toBe(200);
    expect(inc.headers.get("content-disposition")).toContain("income-statement-multi-20260101-20260331.csv");
    const incLines = inc.text.trim().split("\r\n");
    expect(incLines[0]).toBe("Tipe,Kode Akun,Nama Akun,Jan 2026,Feb 2026,Mar 2026,Total");
    expect(incLines.some((l) => l.startsWith("REVENUE,4100,"))).toBe(true);
    expect(incLines.some((l) => l === "TOTAL,,Pendapatan,1000.0000,2000.0000,3000.0000,6000.0000")).toBe(true);
    expect(incLines.some((l) => l === "TOTAL,,Beban,200.0000,500.0000,700.0000,1400.0000")).toBe(true);
    expect(incLines.some((l) => l === "TOTAL,,Laba Bersih,800.0000,1500.0000,2300.0000,4600.0000")).toBe(true);

    const bs = await s.api("/reports/export?report=balance-sheet-multi&from=2026-01-01&to=2026-03-31");
    expect(bs.status, bs.text).toBe(200);
    const bsLines = bs.text.trim().split("\r\n");
    expect(bsLines[0]).toBe("Kelompok,Kode Akun,Nama Akun,Jan 2026,Feb 2026,Mar 2026");
    expect(bsLines.some((l) => l.startsWith("ASSET,1110,"))).toBe(true);
    expect(bsLines.some((l) => l === "TOTAL,,Harta Bersih,800.0000,2300.0000,4600.0000")).toBe(true);
    expect(bsLines.some((l) => l === "TOTAL,,Total Liabilitas & Ekuitas,800.0000,2300.0000,4600.0000")).toBe(true);

    const ch = await s.api("/reports/export?report=chart&from=2026-01-01&to=2026-03-31");
    expect(ch.status, ch.text).toBe(200);
    const chLines = ch.text.trim().split("\r\n");
    expect(chLines[0]).toBe("Periode,Pendapatan,Beban,Laba Bersih,Harta Bersih");
    expect(chLines[1]).toBe("Jan 2026,1000.0000,200.0000,800.0000,800.0000");
  });

  it("filters by dimension across multi-period and single reports", async () => {
    const s = await setup();
    const branch = await s.api("/branches", { body: { name: "Cabang A" } });
    expect(branch.status).toBe(201);
    const branchId = branch.body.id as string;
    await seedJournals(s, branchId);

    const r = await s.api(
      `/reports/income-statement-multi?from=2026-01-01&to=2026-03-31&branchId=${branchId}`,
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.totals.revenue.values["2026-01"]).toBe("0.0000");
    expect(r.body.totals.revenue.values["2026-02"]).toBe("400.0000");
    expect(r.body.totals.revenue.total).toBe("400.0000");

    const bs = await s.api(`/reports/balance-sheet-multi?from=2026-01-01&to=2026-03-31&branchId=${branchId}`);
    expect(bs.status).toBe(200);
    expect(bs.body.totals.assets.values["2026-02"]).toBe("400.0000");

    const tb = await s.api(`/reports/trial-balance?asOf=2026-03-31&branchId=${branchId}`);
    expect(tb.status).toBe(200);
    expect(tb.body.lines.find((l: any) => l.code === "1110").balance).toBe("400.0000");

    const single = await s.api(`/reports/income-statement?from=2026-01-01&to=2026-03-31&branchId=${branchId}`);
    expect(single.body.revenue).toBe("400.0000");
    const singleBs = await s.api(`/reports/balance-sheet?asOf=2026-03-31&branchId=${branchId}`);
    expect(singleBs.status).toBe(200);
    expect(singleBs.body.assets).toBe("400.0000");

    const bad = await s.api("/reports/income-statement-multi?from=2026-01-01&to=2026-03-31&branchId=bad");
    expect(bad.status).toBe(400);
  });

  it("validates granularity, dates and range", async () => {
    const s = await setup();
    const badGran = await s.api("/reports/income-statement-multi?from=2026-01-01&to=2026-03-31&granularity=week");
    expect(badGran.status).toBe(400);
    expect(badGran.body.message).toBe("Invalid granularity");
    const badDate = await s.api("/reports/income-statement-multi?from=2026-13-01&to=2026-03-31");
    expect(badDate.status).toBe(400);
    const reversed = await s.api("/reports/income-statement-multi?from=2026-04-01&to=2026-03-31");
    expect(reversed.status).toBe(400);
    const missing = await s.api("/reports/income-statement-multi");
    expect(missing.status).toBe(400);
    const badBs = await s.api("/reports/balance-sheet-multi?from=2026-01-01&to=2026-03-31&granularity=day");
    expect(badBs.status).toBe(400);
    const badChart = await s.api("/reports/chart?from=2026-01-01&to=2026-03-31&granularity=day");
    expect(badChart.status).toBe(400);
    const badExport = await s.api("/reports/export?report=income-statement-multi&from=2026-01-01&to=2026-03-31&granularity=day");
    expect(badExport.status).toBe(400);
  });
});
