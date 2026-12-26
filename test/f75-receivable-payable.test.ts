// F75: laporan piutang & utang lanjutan — faktur belum lunas, pernyataan piutang/utang,
// DSO pelanggan, limit & sisa kredit, utang per bulan, pembayaran faktur, laporan PPh 23, plus CSV.
import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";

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

interface Ctx {
  token: string;
  companyId: string;
  bank: string;
  api: (path: string, body?: unknown, method?: string) => Promise<{ status: number; body: any; text: string }>;
  csv: (path: string) => Promise<{ status: number; contentType: string; disposition: string; text: string }>;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f75${randomUUID()}@example.com`, password: "secret123", companyName: "F75 AR AP Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (path: string, body?: unknown, method?: string) =>
    call(`/api/v1${path}`, {
      token,
      companyId,
      body,
      method: method ?? (body !== undefined ? "POST" : "GET"),
    });
  const csv = async (path: string) => {
    const res = await fetch(`${base}/api/v1${path}`, {
      headers: { Authorization: `Bearer ${token}`, "X-Company-Id": companyId },
    });
    return {
      status: res.status,
      contentType: res.headers.get("content-type") ?? "",
      disposition: res.headers.get("content-disposition") ?? "",
      text: await res.text(),
    };
  };
  const banks = await api("/bank-accounts");
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!.id;
  return { token, companyId, bank, api, csv };
}

function csvCols(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        q = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      q = true;
    } else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

interface Seeded extends Ctx {
  customerId: string;
  invA: string;
  pinvA: string;
}

// Seed F75:
// - Kontak "Pelanggan A" (C001, limit kredit awal 500.000 → diubah 600.000)
// - Faktur jual A 2026-01-10 Pelanggan A 1.000.000, PPh 23 dipotong 20.000 (no. "PPh-1"), jatuh tempo 2026-01-10
// - Penerimaan 300.000 2026-01-15 → sisa A 680.000
// - Faktur jual B 2026-02-05 Pelanggan B 200.000, jatuh tempo 2026-04-10 → belum jatuh tempo per 2026-03-31
// - Faktur beli 2026-01-12 Supplier A 400.000
// - Pembayaran pembelian 100.000 2026-01-20 → sisa utang 300.000
async function seedLedger(): Promise<Seeded> {
  const s = await setup();
  const post = async (path: string, body: unknown, expected = 201) => {
    const r = await s.api(path, body);
    expect(r.status, `${path}: ${JSON.stringify(r.body)}`).toBe(expected);
    return r.body;
  };

  const customer = await post("/contacts", {
    type: "CUSTOMER",
    code: "C001",
    name: "Pelanggan A",
    creditLimit: "500000",
  });
  expect(customer.creditLimit).toBe("500000.0000");
  const upd = await s.api(`/contacts/${customer.id}`, { creditLimit: "600000" }, "PUT");
  expect(upd.status, JSON.stringify(upd.body)).toBe(200);
  expect(upd.body.creditLimit).toBe("600000.0000");
  const neg = await s.api(`/contacts/${customer.id}`, { creditLimit: "-1" }, "PUT");
  expect(neg.status).toBe(400);

  const invA = await post("/sales-invoices", {
    date: "2026-01-10",
    customerName: "Pelanggan A",
    dueDate: "2026-01-10",
    taxAmount: "0",
    withholdingAmount: "20000",
    withholdingNumber: "PPh-1",
    lines: [{ description: "Barang", qty: "1", unitPrice: "1000000" }],
  });
  await post("/sales-receipts", {
    invoiceId: invA.id,
    bankAccountId: s.bank,
    date: "2026-01-15",
    amount: "300000",
  });
  await post("/sales-invoices", {
    date: "2026-02-05",
    customerName: "Pelanggan B",
    dueDate: "2026-04-10",
    taxAmount: "0",
    lines: [{ description: "Barang", qty: "1", unitPrice: "200000" }],
  });

  const pinvA = await post("/purchase-invoices", {
    date: "2026-01-12",
    supplierName: "Supplier A",
    taxAmount: "0",
    lines: [{ description: "Barang", qty: "1", unitPrice: "400000" }],
  });
  await post("/purchase-payments", {
    invoiceId: pinvA.id,
    bankAccountId: s.bank,
    date: "2026-01-20",
    amount: "100000",
  });

  return { ...s, customerId: customer.id, invA: invA.id, pinvA: pinvA.id };
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0, "127.0.0.1");
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await app.close();
});

describe("F75: laporan piutang & utang lanjutan", () => {
  it("faktur belum lunas piutang & utang + CSV", async () => {
    const s = await seedLedger();

    const ar = await s.api("/reports/unpaid-invoices?asOf=2026-03-31");
    expect(ar.status, JSON.stringify(ar.body)).toBe(200);
    expect(ar.body.kind).toBe("RECEIVABLE");
    expect(ar.body.asOf).toBe("2026-03-31");
    expect(ar.body.groups).toHaveLength(2);
    const ga = ar.body.groups.find((g: any) => g.party === "Pelanggan A");
    expect(ga.outstanding).toBe("680000.0000");
    expect(ga.invoices[0].number).toBe("SI-000001");
    expect(ga.invoices[0].amount).toBe("980000.0000");
    expect(ga.invoices[0].paid).toBe("300000.0000");
    expect(ga.invoices[0].overdue).toBe(true);
    expect(ga.invoices[0].daysOverdue).toBe(80);
    const gb = ar.body.groups.find((g: any) => g.party === "Pelanggan B");
    expect(gb.outstanding).toBe("200000.0000");
    expect(gb.invoices[0].overdue).toBe(false);
    expect(gb.invoices[0].daysOverdue).toBe(0);
    expect(ar.body.totals.outstanding).toBe("880000.0000");
    expect(ar.body.totals.overdue).toBe("680000.0000");
    expect(ar.body.totals.invoiceCount).toBe(2);

    const arCsv = await s.csv("/reports/unpaid-invoices.csv?kind=RECEIVABLE&asOf=2026-03-31");
    expect(arCsv.status).toBe(200);
    expect(arCsv.contentType).toContain("text/csv");
    expect(arCsv.disposition).toContain('filename="unpaid-invoices-receivable-20260331.csv"');
    const arLines = arCsv.text.trimEnd().split(/\r?\n/);
    expect(csvCols(arLines[0])[0]).toBe("Tipe");
    expect(arLines).toHaveLength(4);
    expect(csvCols(arLines[3])[0]).toBe("TOTAL");
    expect(csvCols(arLines[3])[9]).toBe("880000.0000");

    const ap = await s.api("/reports/unpaid-invoices?kind=PAYABLE&asOf=2026-03-31");
    expect(ap.status, JSON.stringify(ap.body)).toBe(200);
    expect(ap.body.kind).toBe("PAYABLE");
    expect(ap.body.groups).toHaveLength(1);
    expect(ap.body.groups[0].party).toBe("Supplier A");
    expect(ap.body.groups[0].outstanding).toBe("300000.0000");
    expect(ap.body.totals.outstanding).toBe("300000.0000");

    const apCsv = await s.csv("/reports/unpaid-invoices.csv?kind=PAYABLE&asOf=2026-03-31");
    expect(apCsv.disposition).toContain('filename="unpaid-invoices-payable-20260331.csv"');
    expect(apCsv.text).toContain("Supplier A");

    const bad = await s.api("/reports/unpaid-invoices?kind=XYZ&asOf=2026-03-31");
    expect(bad.status).toBe(400);
  });

  it("pernyataan piutang & utang + CSV", async () => {
    const s = await seedLedger();

    const missing = await s.api("/reports/customer-statement?from=2026-01-01&to=2026-03-31");
    expect(missing.status).toBe(400);

    const stmt = await s.api(
      "/reports/customer-statement?customer=Pelanggan%20A&from=2026-01-01&to=2026-03-31",
    );
    expect(stmt.status, JSON.stringify(stmt.body)).toBe(200);
    expect(stmt.body.kind).toBe("RECEIVABLE");
    expect(stmt.body.party).toBe("Pelanggan A");
    expect(stmt.body.customer).toBe("Pelanggan A");
    expect(stmt.body.openingBalance).toBe("0.0000");
    expect(stmt.body.totals.closingBalance).toBe("680000.0000");
    expect(stmt.body.rows.length).toBeGreaterThanOrEqual(2);
    expect(stmt.body.unpaidInvoices).toHaveLength(1);
    expect(stmt.body.unpaidInvoices[0].outstanding).toBe("680000.0000");
    expect(stmt.body.unpaidTotal).toBe("680000.0000");

    const stmtCsv = await s.csv(
      "/reports/customer-statement.csv?customer=Pelanggan%20A&from=2026-01-01&to=2026-03-31",
    );
    expect(stmtCsv.status).toBe(200);
    expect(stmtCsv.disposition).toContain('filename="customer-statement-2026-01-01-2026-03-31.csv"');
    const lines = stmtCsv.text.trimEnd().split(/\r?\n/);
    expect(csvCols(lines[0])).toEqual([
      "Tanggal",
      "Tipe",
      "Nomor",
      "Pihak",
      "Keterangan",
      "Debit",
      "Kredit",
      "Saldo",
    ]);
    expect(csvCols(lines[1])[1]).toBe("OPENING");
    expect(csvCols(lines[lines.length - 1])[1]).toBe("CLOSING");
    expect(csvCols(lines[lines.length - 1])[7]).toBe("680000.0000");

    const sup = await s.api(
      "/reports/supplier-statement?supplier=Supplier%20A&from=2026-01-01&to=2026-03-31",
    );
    expect(sup.status, JSON.stringify(sup.body)).toBe(200);
    expect(sup.body.kind).toBe("PAYABLE");
    expect(sup.body.supplier).toBe("Supplier A");
    expect(sup.body.totals.closingBalance).toBe("300000.0000");
    expect(sup.body.unpaidInvoices[0].outstanding).toBe("300000.0000");

    const supCsv = await s.csv(
      "/reports/supplier-statement.csv?supplier=Supplier%20A&from=2026-01-01&to=2026-03-31",
    );
    expect(supCsv.disposition).toContain('filename="supplier-statement-2026-01-01-2026-03-31.csv"');
    expect(supCsv.text).toContain("Supplier A");
  });

  it("DSO pelanggan + CSV", async () => {
    const s = await seedLedger();

    const dso = await s.api("/reports/customer-dso?from=2026-01-01&to=2026-03-31");
    expect(dso.status, JSON.stringify(dso.body)).toBe(200);
    expect(dso.body.days).toBe(90);
    const a = dso.body.rows.find((r: any) => r.customer === "Pelanggan A");
    const b = dso.body.rows.find((r: any) => r.customer === "Pelanggan B");
    expect(a.invoices).toBe(1);
    expect(a.revenue).toBe("1000000.0000");
    expect(a.withholdingAmount).toBe("20000.0000");
    expect(a.billed).toBe("980000.0000");
    expect(a.receipts).toBe("300000.0000");
    expect(a.receiptCount).toBe(1);
    expect(a.receivable).toBe("680000.0000");
    expect(a.dsoDays).toBe("62.45");
    expect(a.avgPaymentDays).toBe("5.00");
    expect(b.billed).toBe("200000.0000");
    expect(b.receivable).toBe("200000.0000");
    expect(b.dsoDays).toBe("90.00");
    expect(b.avgPaymentDays).toBe("0.00");
    expect(dso.body.totals.customerCount).toBe(2);
    expect(dso.body.totals.billed).toBe("1180000.0000");
    expect(dso.body.totals.receipts).toBe("300000.0000");
    expect(dso.body.totals.receivable).toBe("880000.0000");
    expect(dso.body.totals.dsoDays).toBe("67.12");

    const csv = await s.csv("/reports/customer-dso.csv?from=2026-01-01&to=2026-03-31");
    expect(csv.disposition).toContain('filename="customer-dso-2026-01-01-2026-03-31.csv"');
    const lines = csv.text.trimEnd().split(/\r?\n/);
    expect(csvCols(lines[0])[0]).toBe("Pelanggan");
    expect(lines).toHaveLength(4);
    expect(csvCols(lines[3])[0]).toBe("TOTAL");
    expect(csvCols(lines[3])[9]).toBe("67.12");
  });

  it("limit & sisa kredit pelanggan + CSV", async () => {
    const s = await seedLedger();

    const rep = await s.api("/reports/receivable-credit-limits?asOf=2026-03-31");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.asOf).toBe("2026-03-31");
    const a = rep.body.rows.find((r: any) => r.name === "Pelanggan A");
    expect(a.contactId).not.toBeNull();
    expect(a.code).toBe("C001");
    expect(a.hasLimit).toBe(true);
    expect(a.creditLimit).toBe("600000.0000");
    expect(a.outstanding).toBe("680000.0000");
    expect(a.effectiveOutstanding).toBe("680000.0000");
    expect(a.available).toBe("0.0000");
    expect(a.overLimit).toBe("80000.0000");
    expect(a.overLimitFlag).toBe(true);
    const b = rep.body.rows.find((r: any) => r.name === "Pelanggan B");
    expect(b.hasLimit).toBe(false);
    expect(b.creditLimit).toBe("0.0000");
    expect(b.outstanding).toBe("200000.0000");
    expect(b.overLimitFlag).toBe(false);
    expect(rep.body.totals.customerCount).toBe(2);
    expect(rep.body.totals.overLimitCount).toBe(1);
    expect(rep.body.totals.creditLimit).toBe("600000.0000");
    expect(rep.body.totals.available).toBe("0.0000");
    expect(rep.body.totals.overLimit).toBe("80000.0000");

    const csv = await s.csv("/reports/receivable-credit-limits.csv?asOf=2026-03-31");
    expect(csv.disposition).toContain('filename="receivable-credit-limits-20260331.csv"');
    const lines = csv.text.trimEnd().split(/\r?\n/);
    expect(csvCols(lines[0])).toEqual([
      "Kode",
      "Pelanggan",
      "ID Kontak",
      "Limit Kredit",
      "Piutang",
      "Kelebihan Bayar",
      "Piutang Efektif",
      "Sisa Kredit",
      "Melebihi Limit",
    ]);
    expect(csvCols(lines[lines.length - 1])[0]).toBe("TOTAL");
    expect(csvCols(lines[lines.length - 1])[8]).toBe("80000.0000");
  });

  it("utang per bulan + CSV", async () => {
    const s = await seedLedger();

    const rep = await s.api("/reports/payables-by-month?from=2026-01-01&to=2026-02-28");
    expect(rep.status, JSON.stringify(rep.body)).toBe(200);
    expect(rep.body.rows).toHaveLength(2);
    const jan = rep.body.rows[0];
    expect(jan.month).toBe("2026-01");
    expect(jan.purchases).toBe("400000.0000");
    expect(jan.payments).toBe("100000.0000");
    expect(jan.net).toBe("300000.0000");
    expect(jan.closingBalance).toBe("300000.0000");
    expect(jan.suppliers).toHaveLength(1);
    expect(jan.suppliers[0].supplier).toBe("Supplier A");
    expect(jan.suppliers[0].closingBalance).toBe("300000.0000");
    const feb = rep.body.rows[1];
    expect(feb.month).toBe("2026-02");
    expect(feb.net).toBe("0.0000");
    expect(feb.closingBalance).toBe("300000.0000");
    expect(feb.suppliers).toHaveLength(0);
    expect(rep.body.totals.purchases).toBe("400000.0000");
    expect(rep.body.totals.payments).toBe("100000.0000");
    expect(rep.body.totals.closingBalance).toBe("300000.0000");

    const filtered = await s.api(
      "/reports/payables-by-month?from=2026-01-01&to=2026-02-28&supplier=Supplier%20A",
    );
    expect(filtered.body.supplier).toBe("Supplier A");
    expect(filtered.body.rows[0].purchases).toBe("400000.0000");

    const csv = await s.csv("/reports/payables-by-month.csv?from=2026-01-01&to=2026-02-28");
    expect(csv.disposition).toContain('filename="payables-by-month-2026-01-01-2026-02-28.csv"');
    const lines = csv.text.trimEnd().split(/\r?\n/);
    expect(csvCols(lines[0])[0]).toBe("Bulan");
    expect(lines).toHaveLength(4);
    expect(csvCols(lines[3])[0]).toBe("TOTAL");
    expect(csvCols(lines[3])[8]).toBe("300000.0000");
  });

  it("pembayaran faktur penjualan & pembelian + CSV", async () => {
    const s = await seedLedger();

    const all = await s.api("/reports/invoice-payments?kind=ALL&from=2026-01-01&to=2026-03-31");
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(all.body.kind).toBe("ALL");
    expect(all.body.rows).toHaveLength(2);
    expect(all.body.rows[0].kind).toBe("SALES");
    expect(all.body.rows[0].date).toBe("2026-01-15");
    expect(all.body.rows[0].party).toBe("Pelanggan A");
    expect(all.body.rows[0].amount).toBe("300000.0000");
    expect(all.body.rows[0].bankName).toBe("Bank");
    expect(all.body.rows[1].kind).toBe("PURCHASE");
    expect(all.body.rows[1].party).toBe("Supplier A");
    expect(all.body.rows[1].amount).toBe("100000.0000");
    expect(all.body.totals.count).toBe(2);
    expect(all.body.totals.amount).toBe("400000.0000");

    const sales = await s.api("/reports/invoice-payments?kind=SALES&from=2026-01-01&to=2026-03-31");
    expect(sales.body.rows).toHaveLength(1);
    expect(sales.body.rows[0].number).toBe("SPY-000001");

    const purchase = await s.api(
      "/reports/invoice-payments?kind=PURCHASE&from=2026-01-01&to=2026-03-31",
    );
    expect(purchase.body.rows).toHaveLength(1);
    expect(purchase.body.rows[0].number).toBe("PPY-000001");

    const csv = await s.csv("/reports/invoice-payments.csv?kind=ALL&from=2026-01-01&to=2026-03-31");
    expect(csv.disposition).toContain('filename="invoice-payments-all-2026-01-01-2026-03-31.csv"');
    const lines = csv.text.trimEnd().split(/\r?\n/);
    expect(csvCols(lines[0])[0]).toBe("Tipe");
    expect(lines).toHaveLength(4);
    expect(csvCols(lines[3])[0]).toBe("TOTAL");
    expect(csvCols(lines[3])[6]).toBe("400000.0000");

    const bad = await s.api("/reports/invoice-payments?kind=ZZZ&from=2026-01-01&to=2026-03-31");
    expect(bad.status).toBe(400);
  });

  it("laporan PPh 23 penjualan & pembelian + CSV", async () => {
    const s = await seedLedger();

    const sales = await s.api("/reports/withholding-tax?kind=SALES&from=2026-01-01&to=2026-03-31");
    expect(sales.status, JSON.stringify(sales.body)).toBe(200);
    expect(sales.body.kind).toBe("SALES");
    expect(sales.body.rows).toHaveLength(1);
    expect(sales.body.rows[0].source).toBe("INVOICE");
    expect(sales.body.rows[0].party).toBe("Pelanggan A");
    expect(sales.body.rows[0].taxNumber).toBe("PPh-1");
    expect(sales.body.rows[0].baseAmount).toBe("1000000.0000");
    expect(sales.body.rows[0].amount).toBe("20000.0000");
    expect(sales.body.totals.amount).toBe("20000.0000");

    const purchase = await s.api(
      "/reports/withholding-tax?kind=PURCHASE&from=2026-01-01&to=2026-03-31",
    );
    expect(purchase.status, JSON.stringify(purchase.body)).toBe(200);
    expect(purchase.body.kind).toBe("PURCHASE");
    expect(purchase.body.rows).toHaveLength(0);

    const csv = await s.csv("/reports/withholding-tax.csv?kind=SALES&from=2026-01-01&to=2026-03-31");
    expect(csv.disposition).toContain('filename="withholding-tax-sales-2026-01-01-2026-03-31.csv"');
    const lines = csv.text.trimEnd().split(/\r?\n/);
    expect(csvCols(lines[0])[0]).toBe("Sumber");
    expect(lines).toHaveLength(3);
    expect(csvCols(lines[2])[0]).toBe("TOTAL");
    expect(csvCols(lines[2])[7]).toBe("20000.0000");
  });
});
