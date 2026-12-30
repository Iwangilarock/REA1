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
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body };
}

interface Ctx {
  api: (path: string, body?: unknown, method?: string) => Promise<{ status: number; body: any }>;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f221${randomUUID()}@example.com`, password: "secret123", companyName: "F221 PPh23 Item" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, { token, companyId, body, method: method ?? (body !== undefined ? "POST" : "GET") });
  return { api };
}

beforeAll(async () => {
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0, "127.0.0.1");
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  if (app) await app.close();
});

describe("F221: PPh 23 item-level pada faktur penjualan", () => {
  it("menghitung PPh 23 per baris, menjumlah ke withholding faktur, dan rekap laporan item-line", async () => {
    const s = await setup();
    const inv = await s.api("/sales-invoices", {
      date: "2026-03-10",
      customerName: "PT Pelanggan F221",
      lines: [
        { description: "Jasa Konsultan", qty: 1, unitPrice: "10000000", pph23ObjectCode: "24-104-03" },
        { description: "Sewa Alat", qty: 1, unitPrice: "1000000", pph23ObjectCode: "24-102-01", pph23Rate: "15" },
        { description: "Barang non-jasa", qty: 2, unitPrice: "500000" },
      ],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    // Jasa 10jt x 2% = 200rb; sewa 1jt x 15% = 150rb; total withholding 350rb
    expect(inv.body.withholdingAmount).toBe("350000.0000");
    expect(inv.body.withholdingNumber).toBe(`BP23-${inv.body.number}`);

    const detail = await s.api(`/sales-invoices/${inv.body.id}`);
    expect(detail.status).toBe(200);
    const lines = detail.body.lines as any[];
    const jasa = lines.find((l) => l.description === "Jasa Konsultan");
    const sewa = lines.find((l) => l.description === "Sewa Alat");
    const barang = lines.find((l) => l.description === "Barang non-jasa");
    expect(jasa.pph23_object_code).toBe("24-104-03");
    expect(jasa.pph23_amount).toBe("200000.0000");
    expect(jasa.pph23_base).toBe("10000000.0000");
    expect(sewa.pph23_rate).toBe("15.0000");
    expect(sewa.pph23_amount).toBe("150000.0000");
    expect(barang.pph23_amount).toBe("0.0000");
    expect(barang.pph23_object_code).toBe("");

    const rep = await s.api("/reports/pph23-item-lines?month=2026-03");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.count).toBe(2);
    expect(rep.body.totals.amount).toBe("350000.0000");
    expect(rep.body.totals.baseAmount).toBe("11000000.0000");
    const byCode = rep.body.byCode as any[];
    expect(byCode.find((c) => c.objectCode === "24-104-03").amount).toBe("200000.0000");
    expect(byCode.find((c) => c.objectCode === "24-102-01").amount).toBe("150000.0000");

    const csv2 = await s.api("/reports/pph23-item-lines.csv?month=2026-03");
    expect(csv2.status).toBe(200);
    expect(String(csv2.body)).toContain("24-104-03");
    expect(String(csv2.body)).toContain("Jasa Konsultan");

    const empty = await s.api("/reports/pph23-item-lines?month=2026-04");
    expect(empty.status).toBe(200);
    expect(empty.body.count).toBe(0);
    const bad = await s.api("/reports/pph23-item-lines?month=2026-13");
    expect(bad.status).toBe(400);
  });

  it("menolak kode objek invalid dan tarif tanpa kode objek", async () => {
    const s = await setup();
    const badCode = await s.api("/sales-invoices", {
      date: "2026-03-11",
      customerName: "PT Invalid",
      lines: [{ description: "Jasa", qty: 1, unitPrice: "1000000", pph23ObjectCode: "XX-1" }],
    });
    expect(badCode.status).toBe(400);
    const badRate = await s.api("/sales-invoices", {
      date: "2026-03-11",
      customerName: "PT Invalid",
      lines: [{ description: "Jasa", qty: 1, unitPrice: "1000000", pph23Rate: "2" }],
    });
    expect(badRate.status).toBe(400);
  });
});
