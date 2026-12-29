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
  return { status: res.status, body, text };
}

async function setup() {
  const email = `f198-${randomUUID()}@example.com`;
  const reg = await call("/api/v1/auth/register", {
    body: { email, password: "secret123", companyName: "F198 Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (path: string, opts: { body?: unknown; method?: string } = {}) =>
    call(`/api/v1${path}`, {
      token,
      companyId,
      body: opts.body,
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    });
  const accRes = await api("/accounts");
  const accounts = accRes.body.data as { id: string; code: string }[];
  const acc = (code: string) => {
    const a = accounts.find((x) => x.code === code);
    if (!a) throw new Error(`account ${code} missing`);
    return a.id;
  };
  const journal = async (
    date: string,
    lines: { code: string; debit?: string; credit?: string; departmentId?: string }[],
  ) => {
    const r = await api("/journals", {
      body: { date, memo: `t-${date}`, lines: lines.map((l) => ({ ...l, code: l.code })) },
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body;
  };
  return { api, acc, journal, token, companyId };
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

async function seed() {
  const s = await setup();
  const deptA = await s.api("/departments", { body: { name: "Produksi" } });
  expect(deptA.status, JSON.stringify(deptA.body)).toBe(201);
  const deptB = await s.api("/departments", { body: { name: "Pemasaran" } });
  expect(deptB.status, JSON.stringify(deptB.body)).toBe(201);
  const a = deptA.body.id as string;
  const b = deptB.body.id as string;

  // Jan: A revenue 1.000.000, HPP 400.000, beban 100.000 -> laba bersih 500.000
  await s.journal("2026-01-15", [
    { code: "1110", debit: "1000000", departmentId: a },
    { code: "4100", credit: "1000000", departmentId: a },
  ]);
  await s.journal("2026-01-15", [
    { code: "5100", debit: "400000", departmentId: a },
    { code: "1110", credit: "400000", departmentId: a },
  ]);
  await s.journal("2026-01-20", [
    { code: "6100", debit: "100000", departmentId: a },
    { code: "1110", credit: "100000", departmentId: a },
  ]);
  // Feb: A revenue 500.000; B revenue 300.000, beban 50.000 -> laba bersih 250.000
  await s.journal("2026-02-10", [
    { code: "1110", debit: "500000", departmentId: a },
    { code: "4100", credit: "500000", departmentId: a },
  ]);
  await s.journal("2026-02-12", [
    { code: "1110", debit: "300000", departmentId: b },
    { code: "4100", credit: "300000", departmentId: b },
  ]);
  await s.journal("2026-02-14", [
    { code: "6100", debit: "50000", departmentId: b },
    { code: "1110", credit: "50000", departmentId: b },
  ]);
  return { ...s, deptAId: a, deptBId: b };
}

describe("F198 tren & perbandingan laba rugi per dimensi", () => {
  it("tren bulanan per departemen", async () => {
    const s = await seed();
    const r = await s.api(
      "/reports/profit-loss-by-dimension-trend?dimension=department&from=2026-01-01&to=2026-03-31",
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.months).toEqual(["2026-01", "2026-02", "2026-03"]);
    expect(r.body.rows.length).toBe(2);
    const a = r.body.rows.find((x: any) => x.dimensionName === "Produksi");
    const b = r.body.rows.find((x: any) => x.dimensionName === "Pemasaran");
    expect(a.totals).toEqual({
      revenue: "1500000.0000",
      cogs: "400000.0000",
      expenses: "100000.0000",
      grossProfit: "1100000.0000",
      netProfit: "1000000.0000",
    });
    expect(a.months[0]).toEqual({
      month: "2026-01",
      revenue: "1000000.0000",
      cogs: "400000.0000",
      expenses: "100000.0000",
      grossProfit: "600000.0000",
      netProfit: "500000.0000",
    });
    expect(a.months[1].netProfit).toBe("500000.0000");
    expect(a.months[2].netProfit).toBe("0.0000");
    expect(b.totals.netProfit).toBe("250000.0000");
    expect(b.months[0].netProfit).toBe("0.0000");

    // Total per bulan (series) & total keseluruhan
    const feb = r.body.series.find((x: any) => x.month === "2026-02");
    expect(feb.revenue).toBe("800000.0000");
    expect(feb.netProfit).toBe("750000.0000");
    expect(r.body.totals.netProfit).toBe("1250000.0000");

    // Filter satu dimensi
    const onlyA = await s.api(
      `/reports/profit-loss-by-dimension-trend?dimension=department&from=2026-01-01&to=2026-02-28&dimensionId=${s.deptAId}`,
    );
    expect(onlyA.status).toBe(200);
    expect(onlyA.body.rows.length).toBe(1);
    expect(onlyA.body.rows[0].dimensionName).toBe("Produksi");
  });

  it("perbandingan periode kini vs periode lalu", async () => {
    const s = await seed();
    const r = await s.api(
      "/reports/profit-loss-by-dimension-comparison?dimension=department&from=2026-02-01&to=2026-02-28&compareFrom=2026-01-01&compareTo=2026-01-31",
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.compareFrom).toBe("2026-01-01");
    expect(r.body.compareTo).toBe("2026-01-31");
    const a = r.body.rows.find((x: any) => x.dimensionName === "Produksi");
    const b = r.body.rows.find((x: any) => x.dimensionName === "Pemasaran");
    expect(a.current.netProfit).toBe("500000.0000");
    expect(a.previous.netProfit).toBe("500000.0000");
    expect(a.delta.netProfit).toBe("0.0000");
    expect(a.deltaPct.revenue).toBe("-50.00");
    expect(a.deltaPct.netProfit).toBe("0.00");
    expect(b.current.netProfit).toBe("250000.0000");
    expect(b.previous.netProfit).toBe("0.0000");
    expect(b.deltaPct.revenue).toBeNull();
    expect(b.deltaPct.netProfit).toBeNull();
    expect(r.body.totals.current.revenue).toBe("800000.0000");
    expect(r.body.totals.previous.revenue).toBe("1000000.0000");
    expect(r.body.totals.delta.netProfit).toBe("250000.0000");
    expect(r.body.totals.deltaPct.revenue).toBe("-20.00");
  });

  it("pembanding otomatis = periode sebelumnya dengan panjang sama", async () => {
    const s = await seed();
    const r = await s.api(
      "/reports/profit-loss-by-dimension-comparison?dimension=department&from=2026-02-01&to=2026-02-28",
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.compareTo).toBe("2026-01-31");
    expect(r.body.compareFrom).toBe("2026-01-04");
    expect(r.body.totals.previous.revenue).toBe("1000000.0000");
  });

  it("validasi parameter", async () => {
    const s = await seed();
    const badDim = await s.api("/reports/profit-loss-by-dimension-trend?dimension=nope");
    expect(badDim.status).toBe(400);
    const rangeTooBig = await s.api(
      "/reports/profit-loss-by-dimension-trend?dimension=department&from=2020-01-01&to=2026-01-01",
    );
    expect(rangeTooBig.status).toBe(400);
    expect(rangeTooBig.body.message).toContain("max 60 months");
    const reversed = await s.api(
      "/reports/profit-loss-by-dimension-trend?dimension=department&from=2026-03-01&to=2026-01-01",
    );
    expect(reversed.status).toBe(400);
    const badId = await s.api(
      "/reports/profit-loss-by-dimension-trend?dimension=department&dimensionId=abc",
    );
    expect(badId.status).toBe(400);
    const missing = await s.api("/reports/profit-loss-by-dimension-comparison?dimension=department");
    expect(missing.status).toBe(400);
    expect(missing.body.message).toContain("from and to are required");
    const half = await s.api(
      "/reports/profit-loss-by-dimension-comparison?dimension=department&from=2026-02-01&to=2026-02-28&compareFrom=2026-01-01",
    );
    expect(half.status).toBe(400);
    const badCmp = await s.api(
      "/reports/profit-loss-by-dimension-comparison?dimension=department&from=2026-02-01&to=2026-02-28&compareFrom=2026-02-01&compareTo=2026-01-01",
    );
    expect(badCmp.status).toBe(400);
  });

  it("ekspor CSV tren & perbandingan", async () => {
    const s = await seed();
    const trend = await s.api(
      "/reports/export?report=profit-loss-by-dimension-trend&dimension=department&from=2026-01-01&to=2026-02-28",
    );
    expect(trend.status, trend.text.slice(0, 200)).toBe(200);
    expect(trend.text).toContain("Dimensi,Bulan,Pendapatan,HPP,Beban,Laba Kotor,Laba Bersih");
    expect(trend.text).toContain("Produksi,2026-01,1000000.0000,400000.0000,100000.0000,600000.0000,500000.0000");
    expect(trend.text).toContain("Total,2026-02,800000.0000");

    const cmp = await s.api(
      "/reports/export?report=profit-loss-by-dimension-comparison&dimension=department&from=2026-02-01&to=2026-02-28&compareFrom=2026-01-01&compareTo=2026-01-31",
    );
    expect(cmp.status, cmp.text.slice(0, 200)).toBe(200);
    expect(cmp.text).toContain("Dimensi,Pendapatan Kini");
    expect(cmp.text).toContain("Produksi,500000.0000,0.0000,0.0000,500000.0000,500000.0000,500000.0000,0.0000,0.00,-50.00");
    expect(cmp.text).toContain("Total,");
  });

  it("dimensi proyek & tanpa dimensi", async () => {
    const s = await setup();
    await s.journal("2026-01-10", [
      { code: "1110", debit: "200000" },
      { code: "4100", credit: "200000" },
    ]);
    const r = await s.api(
      "/reports/profit-loss-by-dimension-trend?dimension=project&from=2026-01-01&to=2026-01-31",
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.rows.length).toBe(1);
    expect(r.body.rows[0].dimensionId).toBeNull();
    expect(r.body.rows[0].dimensionName).toBe("(Tanpa dimensi)");
    expect(r.body.rows[0].totals.revenue).toBe("200000.0000");
  });
});
