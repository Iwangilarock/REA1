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
  const method = opts.method ?? (opts.body !== undefined ? "POST" : "GET");
  const res = await fetch(base + path, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body };
}

interface Ctx {
  token: string;
  companyId: string;
  bank: string;
  api: (path: string, body?: unknown, method?: string) => Promise<{ status: number; body: any }>;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f203${randomUUID()}@example.com`, password: "secret123", companyName: "Pajak F203" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, { token, companyId, body, method: method ?? (body !== undefined ? "POST" : "GET") });
  const banks = await api("/bank-accounts");
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!.id;
  const serial = await api("/tax-invoice-serials", { prefix: "FP", year: 2026, startNo: 1, endNo: 50 });
  expect(serial.status, JSON.stringify(serial.body)).toBe(201);
  return { token, companyId, bank, api };
}

async function taxInvoice(s: Ctx, body: Record<string, unknown>) {
  const r = await s.api("/tax-invoices", body);
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}

beforeAll(async () => {
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
}, 60000);

afterAll(async () => { await app?.close(); });

describe("F203: Rekonsiliasi PPN Lebih/Kurang Bayar + jurnal koreksi", () => {
  it("laporan menghitung PPN keluaran/masukan dari faktur pajak, cek silang faktur komersial, dan setoran", async () => {
    const s = await setup();
    await taxInvoice(s, { date: "2026-04-05", direction: "OUT", partnerName: "PT A", dpp: 1000000, ppn: 110000, transactionCode: "01" });
    await taxInvoice(s, { date: "2026-04-10", direction: "OUT", partnerName: "PT B", dpp: 454545, ppn: 50000, transactionCode: "01" });
    await taxInvoice(s, { date: "2026-04-12", direction: "IN", partnerName: "PT C", dpp: 545454, ppn: 60000, transactionCode: "01" });

    const si = await s.api("/sales-invoices", {
      date: "2026-04-05", customerName: "PT A", taxAmount: 110000,
      lines: [{ description: "Barang", qty: 1, unitPrice: 1000000 }],
    });
    expect(si.status, JSON.stringify(si.body)).toBe(201);
    const pi = await s.api("/purchase-invoices", {
      date: "2026-04-12", supplierName: "PT C", taxAmount: 60000,
      lines: [{ description: "Bahan", qty: 1, unitPrice: 545454 }],
    });
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);

    const pay = await s.api("/tax-payments", {
      date: "2026-04-25", taxKind: "PPN", period: "2026-04", paymentType: "SSP", amount: "40000", ntpn: "NTPN203", bankAccountId: s.bank,
    });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);

    const rep = await s.api("/reports/vat-reconciliation?month=2026-04");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.output).toBe("160000.0000");
    expect(rep.body.input).toBe("60000.0000");
    expect(rep.body.payable).toBe("100000.0000");
    expect(rep.body.status).toBe("KURANG_BAYAR");
    expect(rep.body.paid).toBe("40000.0000");
    expect(rep.body.remaining).toBe("60000.0000");
    expect(rep.body.settled).toBe(false);
    expect(rep.body.priorCredit).toBe("0.0000");
    expect(rep.body.priorSource).toBe("none");
    expect(rep.body.outputDetail).toHaveLength(2);
    expect(rep.body.inputDetail).toHaveLength(1);
    // cek silang faktur komersial vs faktur pajak
    expect(rep.body.commercial.output).toBe("110000.0000");
    expect(rep.body.commercial.input).toBe("60000.0000");
    expect(rep.body.commercial.differenceOutput).toBe("-50000.0000");
    expect(rep.body.commercial.differenceInput).toBe("0.0000");
    expect(rep.body.commercial.matched).toBe(false);
    const codes = (rep.body.lines as any[]).map((l) => l.code);
    expect(codes).toEqual(["OUTPUT", "INPUT", "PAID", "PAYABLE"]);

    const csv = await s.api("/reports/vat-reconciliation.csv?month=2026-04");
    expect(csv.status).toBe(200);
    expect(String(csv.body)).toContain("Masa Pajak,Kode,Keterangan,Debit,Kredit");
    expect(String(csv.body)).toContain("2026-04,PAYABLE");
  });

  it("posting kurang bayar membuat jurnal koreksi Dr PPN Keluaran / Cr PPN Masukan / Cr Utang PPN, tolak duplikat", async () => {
    const s = await setup();
    await taxInvoice(s, { date: "2026-04-05", direction: "OUT", partnerName: "PT A", dpp: 1000000, ppn: 110000, transactionCode: "01" });
    await taxInvoice(s, { date: "2026-04-06", direction: "OUT", partnerName: "PT B", dpp: 454545, ppn: 50000, transactionCode: "01" });
    await taxInvoice(s, { date: "2026-04-12", direction: "IN", partnerName: "PT C", dpp: 545454, ppn: 60000, transactionCode: "01" });

    const post = await s.api("/vat-reconciliations", { month: "2026-04" });
    expect(post.status, JSON.stringify(post.body)).toBe(201);
    expect(post.body.type).toBe("KURANG_BAYAR");
    expect(post.body.payable).toBe("100000.0000");
    expect(post.body.journalId).toBeTruthy();

    const j = await s.api(`/journals/${post.body.journalId}`);
    expect(j.status).toBe(200);
    const byCode = Object.fromEntries((j.body.lines as any[]).map((l) => [l.code, l]));
    expect(byCode["2110"].debit).toBe("160000.0000");
    expect(byCode["1150"].credit).toBe("60000.0000");
    expect(byCode["2200"].credit).toBe("100000.0000");
    expect(j.body.totalDebit).toBe(j.body.totalCredit);

    const dup = await s.api("/vat-reconciliations", { month: "2026-04" });
    expect(dup.status).toBe(409);

    const list = await s.api("/vat-reconciliations?period=2026-04");
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);

    const rep = await s.api("/reports/vat-reconciliation?month=2026-04");
    expect(rep.body.posted.id).toBe(post.body.id);
  });

  it("lebih bayar → jurnal Dr Lebih Bayar PPN, dikompensasi otomatis bulan berikutnya, void membalik jurnal", async () => {
    const s = await setup();
    await taxInvoice(s, { date: "2026-05-05", direction: "OUT", partnerName: "PT A", dpp: 363636, ppn: 40000, transactionCode: "01" });
    await taxInvoice(s, { date: "2026-05-10", direction: "IN", partnerName: "PT C", dpp: 909090, ppn: 100000, transactionCode: "01" });

    const lb = await s.api("/reports/vat-reconciliation?month=2026-05");
    expect(lb.body.status).toBe("LEBIH_BAYAR");
    expect(lb.body.payable).toBe("-60000.0000");
    expect(lb.body.overpayment).toBe("60000.0000");

    const postLb = await s.api("/vat-reconciliations", { month: "2026-05", memo: "LB Mei" });
    expect(postLb.status, JSON.stringify(postLb.body)).toBe(201);
    expect(postLb.body.type).toBe("LEBIH_BAYAR");
    const j = await s.api(`/journals/${postLb.body.journalId}`);
    const byCode = Object.fromEntries((j.body.lines as any[]).map((l) => [l.code, l]));
    expect(byCode["2110"].debit).toBe("40000.0000");
    expect(byCode["1150"].credit).toBe("100000.0000");
    expect(byCode["1160"].debit).toBe("60000.0000");

    // masa berikutnya otomatis memakai LB Mei sebagai kompensasi
    await taxInvoice(s, { date: "2026-06-05", direction: "OUT", partnerName: "PT A", dpp: 272727, ppn: 30000, transactionCode: "01" });
    await taxInvoice(s, { date: "2026-06-10", direction: "IN", partnerName: "PT C", dpp: 454545, ppn: 50000, transactionCode: "01" });
    const jun = await s.api("/reports/vat-reconciliation?month=2026-06");
    expect(jun.body.priorCredit).toBe("60000.0000");
    expect(jun.body.priorSource).toBe("previous_overpayment");
    expect(jun.body.payable).toBe("-80000.0000");
    expect(jun.body.status).toBe("LEBIH_BAYAR");

    // priorCredit eksplisit menimpa kompensasi otomatis
    const manual = await s.api("/reports/vat-reconciliation?month=2026-06&priorCredit=10000");
    expect(manual.body.priorSource).toBe("manual");
    expect(manual.body.payable).toBe("-30000.0000");

    // void membalik jurnal dan status jadi VOID
    const v = await s.api(`/vat-reconciliations/${postLb.body.id}/void`, {}, "POST");
    expect(v.status, JSON.stringify(v.body)).toBe(200);
    expect(v.body.status).toBe("VOID");
    expect(v.body.voidJournalId).toBeTruthy();
    const rev = await s.api(`/journals/${v.body.voidJournalId}`);
    expect(rev.status).toBe(200);
    expect(rev.body.totalDebit).toBe(rev.body.totalCredit);

    const after = await s.api("/reports/vat-reconciliation?month=2026-06");
    expect(after.body.priorCredit).toBe("0.0000");

    // dapat diposting ulang setelah void
    const repost = await s.api("/vat-reconciliations", { month: "2026-05" });
    expect(repost.status, JSON.stringify(repost.body)).toBe(201);
  });

  it("validasi input & masa nol", async () => {
    const s = await setup();
    expect((await s.api("/reports/vat-reconciliation?month=2026-4")).status).toBe(400);
    expect((await s.api("/reports/vat-reconciliation")).status).toBe(400);
    expect((await s.api("/reports/vat-reconciliation?month=2026-04&priorCredit=-5")).status).toBe(400);
    expect((await s.api("/vat-reconciliations", { month: "2026-01" })).status).toBe(400);
    expect((await s.api("/vat-reconciliations", { month: "bad" })).status).toBe(400);
    expect((await s.api(`/vat-reconciliations/${randomUUID()}/void`, {}, "POST")).status).toBe(404);
    const zero = await s.api("/reports/vat-reconciliation?month=2026-01");
    expect(zero.body.status).toBe("NOL");
    expect(zero.body.settled).toBe(true);
  });
});
