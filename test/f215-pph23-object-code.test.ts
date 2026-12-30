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

interface Ctx {
  token: string;
  companyId: string;
  bankAccountId: string;
  acc: (code: string) => string;
  api: (path: string, body?: unknown, method?: string) => Promise<{ status: number; body: any }>;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f215${randomUUID()}@example.com`, password: "secret123", companyName: "F215 Objek PPh 23" },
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
  const banks = await call("/api/v1/bank-accounts", { token, companyId });
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!;
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, { token, companyId, body, method: method ?? (body !== undefined ? "POST" : "GET") });
  return { token, companyId, bankAccountId: bank.id, acc, api };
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

describe("F215: kode objek pajak PPh 23 pada bukti potong & ePPh 2326", () => {
  it("menyimpan, memvalidasi, dan mengekspor taxObjectCode", async () => {
    const s = await setup();

    const list = await s.api("/pph23-object-codes");
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.rows.some((r: any) => r.code === "24-104-01")).toBe(true);

    const ok = await s.api("/pph23-withholdings", {
      date: "2026-01-10", type: "WITHHELD", counterpartName: "PT Jasa Teknik",
      taxObject: "Jasa Teknik", taxObjectCode: "24-104-01",
      baseAmount: "10000000", expenseAccountId: s.acc("6200"), bankAccountId: s.bankAccountId,
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.taxObjectCode).toBe("24-104-01");

    const got = await s.api(`/pph23-withholdings/${ok.body.id}`);
    expect(got.body.taxObjectCode).toBe("24-104-01");

    const bad = await s.api("/pph23-withholdings", {
      date: "2026-01-11", type: "WITHHELD", counterpartName: "PT Salah Kode",
      taxObject: "Jasa Manajemen", taxObjectCode: "INVALID",
      baseAmount: "1000000", expenseAccountId: s.acc("6200"), bankAccountId: s.bankAccountId,
    });
    expect(bad.status).toBe(400);

    // bukti potong PPh 23 memuat kode
    const bupot = await s.api("/reports/pph23-bupot?month=2026-01");
    expect(bupot.status, JSON.stringify(bupot.body)).toBe(200);
    expect(bupot.body.rows[0].tax_object_code).toBe("24-104-01");

    // ePPh 2326 memuat objectCode pada baris PPh 23
    const rep = await s.api("/reports/epph-2326?month=2026-01");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    const p23Row = rep.body.rows.find((r: any) => r.objectCode === "24-104-01");
    expect(p23Row, JSON.stringify(rep.body.rows)).toBeTruthy();
    expect(p23Row.objectName).toBe("Jasa Teknik");
  });
});
