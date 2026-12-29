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
  const email = `f199-${randomUUID()}@example.com`;
  const reg = await call("/api/v1/auth/register", {
    body: { email, password: "secret123", companyName: "F199 Co" },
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

  // Realisasi Januari: Produksi beban 6100 = 150.000; Pemasaran beban 6100 = 50.000
  await s.journal("2026-01-15", [
    { code: "6100", debit: "150000", departmentId: a },
    { code: "1110", credit: "150000", departmentId: a },
  ]);
  await s.journal("2026-01-16", [
    { code: "6100", debit: "50000", departmentId: b },
    { code: "1110", credit: "50000", departmentId: b },
  ]);

  // Anggaran Januari: global 6100 = 100.000; per dept A = 120.000, B = 80.000
  const acc6100 = s.acc("6100");
  const g = await s.api("/budgets", { body: { accountId: acc6100, period: "2026-01", amount: "100000" } });
  expect(g.status, JSON.stringify(g.body)).toBe(201);
  const ba = await s.api("/budgets", {
    body: { accountId: acc6100, period: "2026-01", amount: "120000", dimensionType: "department", dimensionId: a },
  });
  expect(ba.status, JSON.stringify(ba.body)).toBe(201);
  expect(ba.body.dimensionName).toBe("Produksi");
  const bb = await s.api("/budgets", {
    body: { accountId: acc6100, period: "2026-01", amount: "80000", dimensionType: "department", dimensionId: b },
  });
  expect(bb.status, JSON.stringify(bb.body)).toBe(201);

  return { ...s, deptAId: a, deptBId: b, acc6100 };
}

describe("F199 anggaran per dimensi & realisasi per dimensi", () => {
  it("upsert budget per dimensi: validasi & update in-place", async () => {
    const s = await seed();
    // duplicate upsert updates the same row (tidak membuat baris baru)
    const up = await s.api("/budgets", {
      body: {
        accountId: s.acc6100,
        period: "2026-01",
        amount: "130000",
        dimensionType: "department",
        dimensionId: s.deptAId,
      },
    });
    expect(up.status, JSON.stringify(up.body)).toBe(201);
    const list = await s.api("/budgets?period=2026-01&dimensionType=department");
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    const aRow = list.body.data.find((x: any) => x.dimensionId === s.deptAId);
    expect(aRow.amount).toBe("130000.0000");
    expect(list.body.data.length).toBe(2);

    // validasi pasangan dimensi
    const half = await s.api("/budgets", {
      body: { accountId: s.acc6100, period: "2026-01", amount: "1000", dimensionType: "department" },
    });
    expect(half.status).toBe(400);
    const badType = await s.api("/budgets", {
      body: {
        accountId: s.acc6100,
        period: "2026-01",
        amount: "1000",
        dimensionType: "gudang",
        dimensionId: s.deptAId,
      },
    });
    expect(badType.status).toBe(400);
    const missingDim = await s.api("/budgets", {
      body: {
        accountId: s.acc6100,
        period: "2026-01",
        amount: "1000",
        dimensionType: "department",
        dimensionId: randomUUID(),
      },
    });
    expect(missingDim.status).toBe(404);
  });

  it("laporan budget-vs-actual-by-dimension menghitung selisih & overBudget", async () => {
    const s = await seed();
    const r = await s.api(
      "/reports/budget-vs-actual-by-dimension?dimension=department&period=2026-01",
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.dimension).toBe("department");
    expect(r.body.period).toBe("2026-01");
    expect(r.body.from).toBe("2026-01-01");
    expect(r.body.to).toBe("2026-01-31");
    // default budget global (tanpa dimensi) tidak ikut baris per dimensi
    expect(r.body.rows.length).toBe(2);
    const a = r.body.rows.find((x: any) => x.dimensionName === "Produksi");
    expect(a.budget).toBe("120000.0000");
    expect(a.actual).toBe("150000.0000");
    expect(a.variance).toBe("-30000.0000");
    expect(a.overBudget).toBe(true);
    const b = r.body.rows.find((x: any) => x.dimensionName === "Pemasaran");
    expect(b.budget).toBe("80000.0000");
    expect(b.actual).toBe("50000.0000");
    expect(b.variance).toBe("30000.0000");
    expect(b.overBudget).toBe(false);

    expect(r.body.byDimension.length).toBe(2);
    const dimA = r.body.byDimension.find((x: any) => x.dimensionName === "Produksi");
    expect(dimA.actual).toBe("150000.0000");
    expect(dimA.overBudget).toBe(true);

    expect(r.body.totals).toEqual({
      budget: "200000.0000",
      actual: "200000.0000",
      variance: "0.0000",
      variancePct: "0.00",
    });
  });

  it("anggaran global (tanpa dimensi) dilaporkan terpisah di budget-variance lama", async () => {
    const s = await seed();
    const r = await s.api("/reports/budget-variance?period=2026-01");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const row = r.body.rows.find((x: any) => x.accountCode === "6100");
    expect(row.budget).toBe("100000.0000");
    // realisasi = seluruh beban 6100 tanpa dimensi filter = 200.000
    expect(row.actual).toBe("200000.0000");
    expect(row.overBudget).toBe(true);
  });

  it("CSV export budget-vs-actual-by-dimension", async () => {
    const s = await seed();
    const r = await s.api(
      "/reports/export?report=budget-vs-actual-by-dimension&dimension=department&period=2026-01",
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.text).toContain("Dimensi,Kode Akun,Nama Akun,Anggaran,Realisasi,Selisih");
    expect(r.text).toContain("Produksi");
    expect(r.text).toContain("Pemasaran");
    expect(r.text).toContain("Total");
  });

  it("validasi: period wajib, dimension valid, period invalid", async () => {
    const s = await seed();
    const noPeriod = await s.api("/reports/budget-vs-actual-by-dimension?dimension=department");
    expect(noPeriod.status).toBe(400);
    const badPeriod = await s.api(
      "/reports/budget-vs-actual-by-dimension?dimension=department&period=2026-13",
    );
    expect(badPeriod.status).toBe(400);
    const badDim = await s.api(
      "/reports/budget-vs-actual-by-dimension?dimension=xyz&period=2026-01",
    );
    expect(badDim.status).toBe(400);
  });
});
