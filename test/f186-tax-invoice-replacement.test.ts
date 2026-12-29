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

async function call(path: string, opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.companyId) headers["X-Company-Id"] = opts.companyId;
  const method = opts.method ?? (opts.body ? "POST" : "GET");
  const res = await fetch(base + path, {
    method,
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body };
}

interface Ctx { token: string; companyId: string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f186${randomUUID()}@example.com`, password: "secret123", companyName: "Pajak F186" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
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

beforeAll(async () => {
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
}, 60000);

afterAll(async () => {
  if (app) await app.close();
});

describe("F186 faktur pajak pengganti", () => {
  it("menerbitkan faktur pengganti dengan NSFP sama dan menandai faktur lama REPLACED", async () => {
    const s = await setup();
    const ser = await api(s, "/tax-invoice-serials", { prefix: "FP", year: 2026, startNo: 1, endNo: 100 });
    expect(ser.status, JSON.stringify(ser.body)).toBe(201);
    const orig = await api(s, "/tax-invoices", {
      date: "2026-03-10", direction: "OUT", partnerName: "PT Pembeli", partnerNpwp: "012345678901000",
      transactionCode: "04", dpp: "1000000", ppn: "110000",
    });
    expect(orig.status, JSON.stringify(orig.body)).toBe(201);
    const o = orig.body as { id: string; number: string; tax_invoice_no: string; replacement_seq: number; replaces_id: string | null };
    expect(o.replacement_seq).toBe(0);
    expect(o.replaces_id).toBeNull();

    const r = await api(s, `/tax-invoices/${o.id}/replace`, { dpp: "2000000", ppn: "220000", description: "Revisi" });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.tax_invoice_no).toBe(o.tax_invoice_no);
    expect(r.body.number).not.toBe(o.number);
    expect(r.body.dpp).toBe("2000000.0000");
    expect(r.body.ppn).toBe("220000.0000");
    expect(r.body.status).toBe("POSTED");
    expect(r.body.replaces_id).toBe(o.id);
    expect(r.body.replaces_number).toBe(o.number);
    expect(r.body.replacement_seq).toBe(1);
    expect(r.body.direction).toBe("OUT");
    expect(r.body.partner_name).toBe("PT Pembeli");
    expect(r.body.transaction_code).toBe("04");

    const list = await api(s, "/tax-invoices");
    expect(list.status).toBe(200);
    const rows = list.body.data as { id: string; status: string; replaces_number: string | null; replacement_seq: number }[];
    expect(rows.find((x) => x.id === o.id)!.status).toBe("REPLACED");
    const pub = rows.find((x) => x.id === r.body.id)!;
    expect(pub.status).toBe("POSTED");
    expect(pub.replaces_number).toBe(o.number);

    // faktur yang sudah diganti tidak dapat diganti/di-void lagi
    const again = await api(s, `/tax-invoices/${o.id}/replace`, {});
    expect(again.status).toBe(400);
    expect(again.body.message).toBe("Tax invoice already replaced");
    const voidOld = await api(s, `/tax-invoices/${o.id}/void`, {});
    expect(voidOld.status).toBe(400);

    // faktur pengganti dapat di-void; faktur VOID tidak dapat diganti
    const v = await api(s, `/tax-invoices/${r.body.id}/void`, {});
    expect(v.status).toBe(201);
    const repVoid = await api(s, `/tax-invoices/${r.body.id}/replace`, {});
    expect(repVoid.status).toBe(400);
    expect(repVoid.body.message).toBe("Cannot replace voided tax invoice");
  });

  it("validasi field pengganti", async () => {
    const s = await setup();
    await api(s, "/tax-invoice-serials", { prefix: "FP", year: 2026, startNo: 1, endNo: 100 });
    const orig = await api(s, "/tax-invoices", {
      date: "2026-04-01", direction: "OUT", partnerName: "PT X", dpp: "1000000", ppn: "110000",
    });
    expect(orig.status).toBe(201);
    const id = orig.body.id as string;

    const badCode = await api(s, `/tax-invoices/${id}/replace`, { transactionCode: "1" });
    expect(badCode.status).toBe(400);
    expect(badCode.body.message).toBe("transactionCode must be 2 digits");
    const neg = await api(s, `/tax-invoices/${id}/replace`, { dpp: "-1" });
    expect(neg.status).toBe(400);
    const zero = await api(s, `/tax-invoices/${id}/replace`, { dpp: "0", ppn: "0" });
    expect(zero.status).toBe(400);
    expect(zero.body.message).toBe("DPP and PPN cannot both be zero");
    const badDate = await api(s, `/tax-invoices/${id}/replace`, { date: "besok" });
    expect(badDate.status).toBe(400);
    const badCred = await api(s, `/tax-invoices/${id}/replace`, { creditable: "ya" });
    expect(badCred.status).toBe(400);
    const missing = await api(s, `/tax-invoices/${randomUUID()}/replace`, {});
    expect(missing.status).toBe(404);

    // faktur asli tetap POSTED setelah semua validasi gagal
    const list = await api(s, "/tax-invoices");
    expect((list.body.data as { id: string; status: string }[]).find((x) => x.id === id)!.status).toBe("POSTED");
  });

  it("rantai pengganti berulang dan penanda FG_PENGGANTI di e-Faktur", async () => {
    const s = await setup();
    await api(s, "/tax-invoice-serials", { prefix: "FP", year: 2026, startNo: 1, endNo: 100 });
    const orig = await api(s, "/tax-invoices", {
      date: "2026-05-15", direction: "OUT", partnerName: "PT Y", dpp: "1000000", ppn: "110000",
    });
    expect(orig.status).toBe(201);
    const r1 = await api(s, `/tax-invoices/${orig.body.id}/replace`, { dpp: "1500000", ppn: "165000" });
    expect(r1.status).toBe(201);
    const r2 = await api(s, `/tax-invoices/${r1.body.id}/replace`, { dpp: "1600000", ppn: "176000", creditable: false });
    expect(r2.status).toBe(201);
    expect(r2.body.replacement_seq).toBe(2);
    expect(r2.body.replaces_id).toBe(r1.body.id);
    expect(r2.body.creditable).toBe(false);

    const csv = await raw(s, "/reports/efaktur.csv?direction=OUT&month=2026-05&format=summary");
    expect(csv.status).toBe(200);
    const lines = csv.text.trim().split(/\r?\n/);
    const fk = lines.filter((l) => /^FK,\d/.test(l));
    // hanya 1 baris FK aktif (rantai terbaru), dengan FG_PENGGANTI = 1
    expect(fk.length).toBe(1);
    const cols = fk[0].split(",");
    expect(cols[2]).toBe("1");
    expect(cols[10]).toBe("1600000.0000");

    const xml = await raw(s, "/reports/efaktur.xml?direction=OUT&month=2026-05");
    expect(xml.status).toBe(200);
    expect(xml.text).toContain("<Pengganti>2</Pengganti>");
    expect((xml.text.match(/<Faktur>/g) ?? []).length).toBe(1);
  });
});
