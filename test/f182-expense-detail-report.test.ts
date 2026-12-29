// F182: laporan Rincian Beban (expense-detail) — detail jurnal per akun beban, rekap per akun, filter akun/sumber & CSV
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
  try { body = JSON.parse(text); } catch { /* csv */ }
  return { status: res.status, body, text };
}

async function setup() {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f182-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: "F182 Beban" },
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

describe("F182 laporan Rincian Beban (expense-detail)", () => {
  it("menampilkan detail jurnal akun beban, rekap per akun, filter akun/sumber/tanggal, dan CSV", async () => {
    const s = await setup();
    const accounts = await call("/api/v1/accounts", { token: s.token, companyId: s.companyId });
    const byCode = new Map((accounts.body.data as any[]).map((a) => [a.code, a]));
    const cash = byCode.get("1100")!;
    const gaji = byCode.get("6100")!;
    const sewa = byCode.get("6200")!;
    const rev = byCode.get("4100")!;
    expect(cash && gaji && sewa && rev, "akun default tersedia").toBeTruthy();

    const post = async (date: string, lines: any[]) => {
      const r = await call("/api/v1/journals", { token: s.token, companyId: s.companyId, body: { date, memo: "Beban operasional", lines } });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return r.body;
    };
    const jGaji = await post("2026-02-05", [
      { accountId: gaji.id, debit: "7500000" },
      { accountId: cash.id, credit: "7500000" },
    ]);
    const jSewa = await post("2026-02-20", [
      { accountId: sewa.id, debit: "2000000" },
      { accountId: cash.id, credit: "2000000" },
    ]);
    await post("2026-03-01", [
      { accountId: cash.id, debit: "5000000" },
      { accountId: rev.id, credit: "5000000" },
    ]);
    await post("2025-12-31", [
      { accountId: gaji.id, debit: "1000000" },
      { accountId: cash.id, credit: "1000000" },
    ]);

    // Februari saja: hanya 2 baris beban (pendapatan & jurnal 2025 tidak termasuk).
    const rep = await call("/api/v1/reports/expense-detail?from=2026-02-01&to=2026-02-28", { token: s.token, companyId: s.companyId });
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.rows).toHaveLength(2);
    expect(rep.body.totals.amount).toBe("9500000.0000");
    expect(rep.body.totals.debit).toBe("9500000.0000");
    expect(rep.body.totals.credit).toBe("0.0000");
    expect(rep.body.totals.lines).toBe(2);
    expect(rep.body.totals.accounts).toBe(2);
    expect(rep.body.totals.journals).toBe(2);
    const r0 = rep.body.rows[0];
    expect(r0.accountCode).toBe("6100");
    expect(r0.amount).toBe("7500000.0000");
    expect(r0.journalNumber).toBeTruthy();
    expect(rep.body.byAccount.map((x: any) => x.accountCode)).toEqual(["6100", "6200"]);
    const acc = Object.fromEntries(rep.body.byAccount.map((x: any) => [x.accountCode, x]));
    expect(acc["6100"].amount).toBe("7500000.0000");
    expect(acc["6200"].amount).toBe("2000000.0000");
    expect(acc["6200"].lines).toBe(1);

    // Filter akun berdasarkan kode (parsial).
    const fGaji = await call("/api/v1/reports/expense-detail?account=6100", { token: s.token, companyId: s.companyId });
    expect(fGaji.status).toBe(200);
    expect(fGaji.body.totals.amount).toBe("8500000.0000"); // 7.500.000 (Feb) + 1.000.000 (Des 2025)
    expect(fGaji.body.totals.lines).toBe(2);
    expect(fGaji.body.byAccount[0].accountCode).toBe("6100");

    // Filter akun berdasarkan UUID.
    const fUuid = await call(`/api/v1/reports/expense-detail?account=${gaji.id}`, { token: s.token, companyId: s.companyId });
    expect(fUuid.body.totals.amount).toBe("8500000.0000");

    // Filter sumber yang tidak cocok → kosong.
    const fSrc = await call("/api/v1/reports/expense-detail?source=tidakada", { token: s.token, companyId: s.companyId });
    expect(fSrc.status).toBe(200);
    expect(fSrc.body.rows).toHaveLength(0);
    expect(fSrc.body.totals.amount).toBe("0.0000");

    // Rentang terbalik → 400; tanggal tidak valid → 400.
    const badRange = await call("/api/v1/reports/expense-detail?from=2026-03-01&to=2026-02-01", { token: s.token, companyId: s.companyId });
    expect(badRange.status).toBe(400);
    const badDate = await call("/api/v1/reports/expense-detail?from=abc", { token: s.token, companyId: s.companyId });
    expect(badDate.status).toBe(400);

    // CSV lewat export generik.
    const csv = await call("/api/v1/reports/export?report=expense-detail&from=2026-02-01&to=2026-02-28", { token: s.token, companyId: s.companyId });
    expect(csv.status, csv.text).toBe(200);
    expect(csv.text).toContain("No. Jurnal");
    expect(csv.text).toContain("6100");
    expect(csv.text).toContain("7500000.0000");
    expect(csv.text).toContain("TOTAL");

    void jGaji; void jSewa;
  });
});
