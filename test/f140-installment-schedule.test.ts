import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";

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

let seq = 0;

async function setup() {
  seq += 1;
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f140-${seq}-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: `F140 ${seq}` },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const s = { token: reg.body.token as string, companyId: reg.body.company.id as string };
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
  return { api, ...s };
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});

afterAll(async () => { await app?.close(); });

describe("F140 Jadwal Pembayaran per Termin (syarat pembayaran cicilan)", () => {
  it("membagi faktur ke termin, menandai jatuh tempo, dan ekspor CSV", async () => {
    const s = await setup();
    const term = await s.api("/payment-terms", {
      name: "50/50 Net 30",
      days: 30,
      installments: [
        { installmentNo: 1, percent: 50, days: 10 },
        { installmentNo: 2, percent: 50, days: 40 },
      ],
    });
    expect(term.status, JSON.stringify(term.body)).toBe(201);

    const inv = await s.api("/sales-invoices", {
      date: "2026-01-31",
      customerName: "PT Termin",
      paymentTermId: term.body.id,
      lines: [{ description: "Jasa", qty: 1, unitPrice: 2000000 }],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);

    const early = await s.api("/reports/installment-schedule?asOf=2026-02-01");
    expect(early.status, JSON.stringify(early.body)).toBe(200);
    expect(early.body.rows.length).toBe(2);
    const [r1, r2] = early.body.rows;
    expect(Number(r1.amount)).toBe(1000000);
    expect(Number(r2.amount)).toBe(1000000);
    expect(r1.dueDate).toBe("2026-02-10");
    expect(r2.dueDate).toBe("2026-03-12");
    expect(r1.status).toBe("BELUM");
    expect(r2.status).toBe("BELUM");
    expect(Number(early.body.totals.outstanding)).toBe(2000000);

    const late = await s.api("/reports/installment-schedule?asOf=2026-03-15");
    expect(late.status, JSON.stringify(late.body)).toBe(200);
    expect(late.body.rows[0].status).toBe("JATUH TEMPO");
    expect(late.body.rows[1].status).toBe("JATUH TEMPO");
    expect(late.body.totals.overdueCount).toBe(2);
    expect(Number(late.body.totals.overdueAmount)).toBe(2000000);

    const filtered = await s.api("/reports/installment-schedule?asOf=2026-03-15&customer=PT%20Lain");
    expect(filtered.status, JSON.stringify(filtered.body)).toBe(200);
    expect(filtered.body.rows.length).toBe(0);

    const csv = await s.api("/reports/export?report=installment-schedule&asOf=2026-03-15");
    expect(csv.status, csv.text).toBe(200);
    expect(csv.text).toContain("Nomor Faktur");
    expect(csv.text).toContain("PT Termin");
    expect(csv.text).toContain("JATUH TEMPO");
  });
});
