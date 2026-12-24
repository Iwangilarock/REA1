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
  return { status: res.status, body };
}

async function setup() {
  const email = `open${randomUUID()}@example.com`;
  const reg = await call("/api/v1/auth/register", {
    body: { email, password: "secret123", companyName: "Open Co" },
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
  return { token, companyId, api, acc };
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

describe("saldo awal per dimensi", () => {
  it("simpan, upsert, list dengan total, dan hapus", async () => {
    const s = await setup();
    const branch = await s.api("/branches", { body: { name: "Cabang A" } });
    expect(branch.status, JSON.stringify(branch.body)).toBe(201);
    const branchId = branch.body.id as string;

    const created = await s.api("/dimension-opening-balances", {
      body: {
        dimension: "branch",
        dimensionId: branchId,
        accountId: s.acc("1110"),
        debit: "500000",
        credit: "0",
        asOfDate: "2026-01-01",
      },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.dimensionType).toBe("branch");
    expect(created.body.dimensionId).toBe(branchId);
    expect(created.body.dimensionName).toBe("Cabang A");
    expect(created.body.accountCode).toBe("1110");
    expect(created.body.debit).toBe("500000.0000");
    expect(created.body.net).toBe("500000.0000");
    expect(created.body.asOfDate).toBe("2026-01-01");

    // Upsert same dimension+account
    const updated = await s.api("/dimension-opening-balances", {
      body: {
        dimension: "branch",
        dimensionId: branchId,
        accountId: s.acc("1110"),
        debit: "750000",
        credit: "0",
        asOfDate: "2026-01-01",
      },
    });
    expect(updated.status, JSON.stringify(updated.body)).toBe(201);
    expect(updated.body.id).toBe(created.body.id);
    expect(updated.body.debit).toBe("750000.0000");

    // Second row (credit) on a different account
    const second = await s.api("/dimension-opening-balances", {
      body: {
        dimension: "branch",
        dimensionId: branchId,
        accountId: s.acc("3100"),
        debit: "0",
        credit: "200000",
        asOfDate: "2026-01-01",
      },
    });
    expect(second.status, JSON.stringify(second.body)).toBe(201);

    const list = await s.api(`/dimension-opening-balances?dimension=branch&dimensionId=${branchId}`);
    expect(list.status).toBe(200);
    expect(list.body.rows.length).toBe(2);
    expect(list.body.totals).toEqual({
      debit: "750000.0000",
      credit: "200000.0000",
      net: "550000.0000",
    });

    const del = await s.api(`/dimension-opening-balances/${second.body.id}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(del.body.deleted).toBe(true);
    const after = await s.api("/dimension-opening-balances?dimension=branch");
    expect(after.body.rows.length).toBe(1);

    const delAgain = await s.api(`/dimension-opening-balances/${second.body.id}`, { method: "DELETE" });
    expect(delAgain.status).toBe(404);
  });

  it("validasi input saldo awal", async () => {
    const s = await setup();
    const branch = await s.api("/branches", { body: { name: "Cabang B" } });
    const branchId = branch.body.id as string;

    const badDim = await s.api("/dimension-opening-balances", {
      body: { dimension: "nope", dimensionId: branchId, accountId: s.acc("1110"), debit: "100" },
    });
    expect(badDim.status).toBe(400);

    const missingBranch = await s.api("/dimension-opening-balances", {
      body: { dimension: "branch", dimensionId: randomUUID(), accountId: s.acc("1110"), debit: "100" },
    });
    expect(missingBranch.status).toBe(404);
    expect(missingBranch.body.message).toContain("Branch not found");

    const noAcc = await s.api("/dimension-opening-balances", {
      body: { dimension: "branch", dimensionId: branchId, accountId: randomUUID(), debit: "100" },
    });
    expect(noAcc.status).toBe(400);
    expect(noAcc.body.message).toContain("Account not found");

    const zero = await s.api("/dimension-opening-balances", {
      body: { dimension: "branch", dimensionId: branchId, accountId: s.acc("1110"), debit: "0", credit: "0" },
    });
    expect(zero.status).toBe(400);

    const negative = await s.api("/dimension-opening-balances", {
      body: { dimension: "branch", dimensionId: branchId, accountId: s.acc("1110"), debit: "-5" },
    });
    expect(negative.status).toBe(400);

    const badDate = await s.api("/dimension-opening-balances", {
      body: {
        dimension: "branch",
        dimensionId: branchId,
        accountId: s.acc("1110"),
        debit: "100",
        asOfDate: "01-01-2026",
      },
    });
    expect(badDate.status).toBe(400);
  });

  it("laporan mutasi saldo per dimensi menyertakan saldo awal saat opening=true", async () => {
    const s = await setup();
    const branch = await s.api("/branches", { body: { name: "Cabang C" } });
    const branchId = branch.body.id as string;
    const opening = await s.api("/dimension-opening-balances", {
      body: {
        dimension: "branch",
        dimensionId: branchId,
        accountId: s.acc("1110"),
        debit: "300000",
        asOfDate: "2026-01-01",
      },
    });
    expect(opening.status, JSON.stringify(opening.body)).toBe(201);

    const journal = await s.api("/journals", {
      body: {
        date: "2026-02-10",
        memo: "Penjualan",
        lines: [
          { accountId: s.acc("1110"), debit: "100000", branchId },
          { accountId: s.acc("4100"), credit: "100000", branchId },
        ],
      },
    });
    expect(journal.status, JSON.stringify(journal.body)).toBe(201);

    const plain = await s.api("/reports/balance-by-dimension?dimension=branch");
    expect(plain.status).toBe(200);
    expect(plain.body.rows.length).toBe(1);
    expect(plain.body.rows[0].openingDebit).toBeUndefined();
    expect(plain.body.totals.totalDebit).toBe("100000.0000");

    const withOpening = await s.api("/reports/balance-by-dimension?dimension=branch&opening=true");
    expect(withOpening.status).toBe(200);
    const row = withOpening.body.rows[0];
    expect(row.dimensionId).toBe(branchId);
    expect(row.dimensionName).toBe("Cabang C");
    expect(row.openingDebit).toBe("300000.0000");
    expect(row.openingCredit).toBe("0.0000");
    expect(row.openingNet).toBe("300000.0000");
    expect(row.totalDebit).toBe("100000.0000");
    expect(row.totalCredit).toBe("100000.0000");
    expect(row.net).toBe("0.0000");
    expect(row.closingNet).toBe("300000.0000");
    expect(withOpening.body.totals).toEqual({
      openingDebit: "300000.0000",
      openingCredit: "0.0000",
      openingNet: "300000.0000",
      totalDebit: "100000.0000",
      totalCredit: "100000.0000",
      net: "0.0000",
      closingNet: "300000.0000",
    });
  });

  it("dimensi dengan saldo awal tapi tanpa mutasi tetap muncul saat opening=true", async () => {
    const s = await setup();
    const dept = await s.api("/departments", { body: { name: "Dept X" } });
    expect(dept.status, JSON.stringify(dept.body)).toBe(201);
    const opening = await s.api("/dimension-opening-balances", {
      body: {
        dimension: "department",
        dimensionId: dept.body.id,
        accountId: s.acc("5100") || s.acc("5000"),
        debit: "120000",
        asOfDate: "2026-01-01",
      },
    });
    expect(opening.status, JSON.stringify(opening.body)).toBe(201);

    const r = await s.api("/reports/balance-by-dimension?dimension=department&opening=true");
    expect(r.status).toBe(200);
    expect(r.body.rows.length).toBe(1);
    expect(r.body.rows[0].dimensionName).toBe("Dept X");
    expect(r.body.rows[0].openingDebit).toBe("120000.0000");
    expect(r.body.rows[0].closingNet).toBe("120000.0000");
  });
});
