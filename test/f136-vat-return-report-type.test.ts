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
  const method = opts.method ?? (opts.body ? "POST" : "GET");
  const res = await fetch(base + path, { method, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body };
}

interface Ctx { token: string; companyId: string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f136${randomUUID()}@example.com`, password: "secret123", companyName: "PPN F136" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const ser = await call("/api/v1/tax-invoice-serials", {
    token, companyId, body: { prefix: "FP", year: 2026, startNo: 1, endNo: 100 },
  });
  expect(ser.status, JSON.stringify(ser.body)).toBe(201);
  return { token, companyId };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

async function raw(s: Ctx, path: string) {
  const res = await fetch(`${base}/api/v1${path}`, {
    headers: { Authorization: `Bearer ${s.token}`, "X-Company-Id": s.companyId },
  });
  return { status: res.status, text: await res.text() };
}

async function seed(s: Ctx) {
  const rows = [
    { date: "2026-01-05", direction: "OUT", partnerName: "PT Lokal", transactionCode: "01", dpp: "1000000", ppn: "110000" },
    { date: "2026-01-09", direction: "IN", partnerName: "PT Supplier", dpp: "600000", ppn: "66000" },
    { date: "2026-01-10", direction: "IN", partnerName: "PT Non Kredit", dpp: "200000", ppn: "22000", creditable: false },
  ];
  for (const row of rows) {
    const r = await api(s, "/tax-invoices", row);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
  }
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

describe("F136 SPT Masa PPN - tipe pelaporan & status kredit", () => {
  it("default ALL returns both sides with creditable marker and intact totals", async () => {
    const s = await setup();
    await seed(s);
    const r = await api(s, "/reports/vat-return?month=2026-01");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.report_type).toBe("ALL");
    expect(r.body.creditable_filter).toBe("ALL");
    expect(r.body.detail_out).toHaveLength(1);
    expect(r.body.detail_in).toHaveLength(2);
    expect(r.body.detail_in.map((x: any) => x.creditable)).toEqual([true, false]);
    expect(r.body.detail_in[1].creditable_status).toBe("TIDAK_DIKREDITKAN");
    expect(r.body.output).toBe("110000.0000");
    expect(r.body.input).toBe("88000.0000");
    expect(r.body.payable).toBe("22000.0000");
  });

  it("type=OUTPUT hides input details, type=INPUT hides output details, totals unchanged", async () => {
    const s = await setup();
    await seed(s);
    const out = await api(s, "/reports/vat-return?month=2026-01&type=OUTPUT");
    expect(out.status, JSON.stringify(out.body)).toBe(200);
    expect(out.body.report_type).toBe("OUTPUT");
    expect(out.body.detail_out).toHaveLength(1);
    expect(out.body.detail_in).toHaveLength(0);
    expect(out.body.payable).toBe("22000.0000");
    const inp = await api(s, "/reports/vat-return?month=2026-01&type=INPUT");
    expect(inp.body.detail_out).toHaveLength(0);
    expect(inp.body.detail_in).toHaveLength(2);
    expect(inp.body.input).toBe("88000.0000");
    expect(inp.body.payable).toBe("22000.0000");
  });

  it("creditable filter narrows input details only", async () => {
    const s = await setup();
    await seed(s);
    const cr = await api(s, "/reports/vat-return?month=2026-01&creditable=CREDITED");
    expect(cr.status, JSON.stringify(cr.body)).toBe(200);
    expect(cr.body.detail_in).toHaveLength(1);
    expect(cr.body.detail_in[0].partner_name).toBe("PT Supplier");
    expect(cr.body.detail_out).toHaveLength(1);
    const nc = await api(s, "/reports/vat-return?month=2026-01&creditable=NOT_CREDITED");
    expect(nc.body.detail_in).toHaveLength(1);
    expect(nc.body.detail_in[0].partner_name).toBe("PT Non Kredit");
    expect(nc.body.input).toBe("88000.0000");
  });

  it("rejects invalid type and creditable values", async () => {
    const s = await setup();
    const badType = await api(s, "/reports/vat-return?month=2026-01&type=BOTH");
    expect(badType.status).toBe(400);
    expect(badType.body.message).toContain("type must be ALL, OUTPUT, or INPUT");
    const badCred = await api(s, "/reports/vat-return?month=2026-01&creditable=YES");
    expect(badCred.status).toBe(400);
    expect(badCred.body.message).toContain("creditable must be ALL, CREDITED, or NOT_CREDITED");
  });

  it("CSV export honours type and creditable filters", async () => {
    const s = await setup();
    await seed(s);
    const all = await raw(s, "/reports/vat-return.csv?month=2026-01");
    expect(all.status).toBe(200);
    expect(all.text).toContain("PT Lokal");
    expect(all.text).toContain("PT Supplier");
    expect(all.text).toContain("PT Non Kredit");
    const outOnly = await raw(s, "/reports/vat-return.csv?month=2026-01&type=OUTPUT");
    expect(outOnly.status).toBe(200);
    expect(outOnly.text).toContain("PT Lokal");
    expect(outOnly.text).not.toContain("PT Supplier");
    const credited = await raw(s, "/reports/vat-return.csv?month=2026-01&creditable=CREDITED");
    expect(credited.text).toContain("PT Supplier");
    expect(credited.text).not.toContain("PT Non Kredit");
  });
});
