// F197: rekonsiliasi manual lintas modul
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
    body: { email: `f197-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: "F197 Recon" },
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

describe("F197 manual cross-module reconciliation", () => {
  it("creates matched & difference pairs, validates, voids, lists totals, exports CSV, isolates companies", async () => {
    const s = await setup();
    const s2 = await setup();

    // matched pair: GR vs PI same value
    const ok = await call("/api/v1/manual-reconciliations", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-12-10",
        moduleA: "goods_receipt",
        refA: "GR-001",
        amountA: 1000000,
        moduleB: "purchase_invoice",
        refB: "PI-001",
        amountB: "1000000.0000",
        note: "cocok",
      },
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.moduleA).toBe("GOODS_RECEIPT");
    expect(ok.body.moduleB).toBe("PURCHASE_INVOICE");
    expect(Number(ok.body.difference)).toBe(0);
    expect(ok.body.status).toBe("MATCHED");

    // difference pair: DO vs SI with 50.000 selisih
    const diff = await call("/api/v1/manual-reconciliations", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-12-11",
        moduleA: "DELIVERY_ORDER",
        refA: "DO-009",
        amountA: 500000,
        moduleB: "SALES_INVOICE",
        refB: "SI-009",
        amountB: 450000,
        note: "bedà potong",
      },
    });
    expect(diff.status, JSON.stringify(diff.body)).toBe(201);
    expect(Number(diff.body.difference)).toBe(50000);
    expect(diff.body.status).toBe("DIFFERENCE");

    // validation errors
    const sameMod = await call("/api/v1/manual-reconciliations", {
      token: s.token, companyId: s.companyId,
      body: { moduleA: "JOURNAL", refA: "J1", amountA: 1, moduleB: "JOURNAL", refB: "J2", amountB: 1 },
    });
    expect(sameMod.status).toBe(400);
    const badMod = await call("/api/v1/manual-reconciliations", {
      token: s.token, companyId: s.companyId,
      body: { moduleA: "NOPE", refA: "J1", amountA: 1, moduleB: "JOURNAL", refB: "J2", amountB: 1 },
    });
    expect(badMod.status).toBe(400);
    const noRef = await call("/api/v1/manual-reconciliations", {
      token: s.token, companyId: s.companyId,
      body: { moduleA: "GOODS_RECEIPT", refA: " ", amountA: 1, moduleB: "JOURNAL", refB: "J2", amountB: 1 },
    });
    expect(noRef.status).toBe(400);
    const noAmt = await call("/api/v1/manual-reconciliations", {
      token: s.token, companyId: s.companyId,
      body: { moduleA: "GOODS_RECEIPT", refA: "GR-X", moduleB: "JOURNAL", refB: "J2", amountB: 1 },
    });
    expect(noAmt.status).toBe(400);
    const badDate = await call("/api/v1/manual-reconciliations", {
      token: s.token, companyId: s.companyId,
      body: { date: "2026-02-30", moduleA: "GOODS_RECEIPT", refA: "GR-Y", amountA: 1, moduleB: "JOURNAL", refB: "J2", amountB: 1 },
    });
    expect(badDate.status).toBe(400);

    // duplicate active pair → 409
    const dup = await call("/api/v1/manual-reconciliations", {
      token: s.token, companyId: s.companyId,
      body: { moduleA: "GOODS_RECEIPT", refA: "GR-001", amountA: 1000000, moduleB: "PURCHASE_INVOICE", refB: "PI-001", amountB: 999000 },
    });
    expect(dup.status).toBe(409);

    // list all + totals
    const list = await call("/api/v1/manual-reconciliations", { token: s.token, companyId: s.companyId });
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(2);
    expect(list.body.totals).toMatchObject({ pairs: 2, matched: 1, difference: 1 });
    expect(Number(list.body.totals.differenceTotal)).toBe(50000);

    // filters: status, module, ref, date range
    const onlyDiff = await call("/api/v1/manual-reconciliations?status=DIFFERENCE", { token: s.token, companyId: s.companyId });
    expect(onlyDiff.body.data.length).toBe(1);
    expect(onlyDiff.body.data[0].refA).toBe("DO-009");
    const byMod = await call("/api/v1/manual-reconciliations?moduleB=PURCHASE_INVOICE", { token: s.token, companyId: s.companyId });
    expect(byMod.body.data.length).toBe(1);
    const byRef = await call("/api/v1/manual-reconciliations?ref=DO-", { token: s.token, companyId: s.companyId });
    expect(byRef.body.data.length).toBe(1);
    const byRange = await call("/api/v1/manual-reconciliations?from=2026-12-11&to=2026-12-31", { token: s.token, companyId: s.companyId });
    expect(byRange.body.data.length).toBe(1);
    expect(byRange.body.data[0].refA).toBe("DO-009");
    const badFilter = await call("/api/v1/manual-reconciliations?moduleA=NOPE", { token: s.token, companyId: s.companyId });
    expect(badFilter.status).toBe(400);
    const badStatus = await call("/api/v1/manual-reconciliations?status=NOPE", { token: s.token, companyId: s.companyId });
    expect(badStatus.status).toBe(400);
    const badRange = await call("/api/v1/manual-reconciliations?from=2026-13-01", { token: s.token, companyId: s.companyId });
    expect(badRange.status).toBe(400);

    // report endpoint mirrors list
    const report = await call("/api/v1/reports/manual-reconciliations?moduleA=DELIVERY_ORDER", { token: s.token, companyId: s.companyId });
    expect(report.status).toBe(200);
    expect(report.body.data.length).toBe(1);

    // CSV export
    const csv = await call("/api/v1/reports/manual-reconciliations/export", { token: s.token, companyId: s.companyId });
    expect(csv.status).toBe(200);
    expect(csv.text.split("\n")[0]).toContain("Modul A");
    expect(csv.text).toContain("GOODS_RECEIPT");
    expect(csv.text).toContain("DIFFERENCE");
    expect(csv.text).toContain("50000.0000");

    // void → status VOID, excluded from totals; double void 400
    const v = await call(`/api/v1/manual-reconciliations/${diff.body.id}/void`, {
      token: s.token, companyId: s.companyId, body: {},
    });
    expect(v.status, JSON.stringify(v.body)).toBe(201);
    expect(v.body.status).toBe("VOID");
    const v2 = await call(`/api/v1/manual-reconciliations/${diff.body.id}/void`, {
      token: s.token, companyId: s.companyId, body: {},
    });
    expect(v2.status).toBe(400);
    const afterVoid = await call("/api/v1/manual-reconciliations", { token: s.token, companyId: s.companyId });
    expect(afterVoid.body.totals).toMatchObject({ pairs: 1, matched: 1, difference: 0 });
    expect(Number(afterVoid.body.totals.differenceTotal)).toBe(0);

    // voided pair can be re-created
    const re = await call("/api/v1/manual-reconciliations", {
      token: s.token, companyId: s.companyId,
      body: { date: "2026-12-12", moduleA: "DELIVERY_ORDER", refA: "DO-009", amountA: 500000, moduleB: "SALES_INVOICE", refB: "SI-009", amountB: 500000 },
    });
    expect(re.status, JSON.stringify(re.body)).toBe(201);
    expect(re.body.status).toBe("MATCHED");

    // not found
    const nf = await call(`/api/v1/manual-reconciliations/${randomUUID()}/void`, {
      token: s.token, companyId: s.companyId, body: {},
    });
    expect(nf.status).toBe(404);

    // other company isolated
    const other = await call("/api/v1/manual-reconciliations", { token: s2.token, companyId: s2.companyId });
    expect(other.status).toBe(200);
    expect(other.body.data.length).toBe(0);
    const otherVoid = await call(`/api/v1/manual-reconciliations/${ok.body.id}/void`, {
      token: s2.token, companyId: s2.companyId, body: {},
    });
    expect(otherVoid.status).toBe(404);
  });
});
