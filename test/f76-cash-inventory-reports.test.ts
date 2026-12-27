// F76: laporan kas & bank lanjutan dan persediaan (daftar kas, rekening koran,
// arus kas per akun, rekonsiliasi bank, status rekonsiliasi, giro mundur, ringkasan
// & rincian pembayaran/penerimaan per bank, kartu stok, nilai persediaan, umur
// persediaan, ketersediaan stok) plus CSV.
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
  kas: string;
  warehouseId: string;
  itemId: string;
  itemCode: string;
  api: (path: string, body?: unknown, method?: string) => Promise<{ status: number; body: any; text: string }>;
  csv: (path: string) => Promise<{ status: number; contentType: string; disposition: string; text: string }>;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f76${randomUUID()}@example.com`, password: "secret123", companyName: "F76 Kas Gudang Co" },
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
  const list = banks.body.data as { id: string; name: string }[];
  const bank = list.find((b) => b.name === "Bank")!.id;
  const kas = list.find((b) => b.name === "Kas")!.id;
  const wh = await api("/warehouses", { name: "Gudang Utama" });
  expect(wh.status, JSON.stringify(wh.body)).toBe(201);
  const itemCode = `F76-${randomUUID().slice(0, 6)}`;
  const item = await api("/items", { code: itemCode, name: "Semen", unit: "Sak", sellingPrice: "0" });
  expect(item.status, JSON.stringify(item.body)).toBe(201);
  return {
    token,
    companyId,
    bank,
    kas,
    warehouseId: wh.body.id as string,
    itemId: item.body.id as string,
    itemCode,
    api,
    csv,
  };
}

// Seed F76:
// - Penyesuaian stok (qty = target) 100 Sak @50.000 2026-01-01, target 150 (+50 @60.000) 2026-02-10
// - Penerimaan kas Bank 500 pada 2026-01-10, pembayaran 200 pada 2026-01-11
// - Transfer Kas → Bank 300 pada 2026-02-01
// - Penerimaan Bank 50 bertanggal 2027-01-10 (giro mundur)
async function seed(): Promise<Ctx> {
  const s = await setup();
  const post = async (path: string, body: unknown) => {
    const r = await s.api(path, body);
    expect(r.status, `${path}: ${JSON.stringify(r.body)}`).toBe(201);
    return r.body;
  };
  await post("/item-adjustments", {
    itemId: s.itemId,
    warehouseId: s.warehouseId,
    date: "2026-01-01",
    qty: "100",
    unitCost: "50000",
    memo: "Stok awal",
  });
  await post("/item-adjustments", {
    itemId: s.itemId,
    warehouseId: s.warehouseId,
    date: "2026-02-10",
    qty: "150",
    unitCost: "60000",
    memo: "Stok tambahan (target 150)",
  });
  await post("/cash-receipts", {
    bankAccountId: s.bank,
    date: "2026-01-10",
    amount: "500",
    contraAccountCode: "4100",
  });
  await post("/cash-payments", {
    bankAccountId: s.bank,
    date: "2026-01-11",
    amount: "200",
    contraAccountCode: "5100",
    memo: "Beban",
  });
  await post("/cash-transfers", {
    fromBankAccountId: s.kas,
    toBankAccountId: s.bank,
    date: "2026-02-01",
    amount: "300",
    memo: "Setor",
  });
  await post("/cash-receipts", {
    bankAccountId: s.bank,
    date: "2027-01-10",
    amount: "50",
    contraAccountCode: "4100",
  });
  return s;
}

describe("F76 laporan kas/bank & persediaan", () => {
  let s: Ctx;

  beforeAll(async () => {
    app = await NestFactory.create(AppModule, { logger: false });
    app.useGlobalFilters(new DomainErrorFilter());
    await app.listen(0);
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    s = await seed();
  });

  afterAll(async () => {
    await app.close();
  });

  it("daftar kas: saldo awal, masuk, keluar, saldo akhir per rekening", async () => {
    const r = await s.api("/reports/cash-list?from=2026-01-01&to=2026-01-31");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const bank = (r.body.rows as any[]).find((x) => x.name === "Bank");
    expect(bank.inflow).toBe("500.0000");
    expect(bank.outflow).toBe("200.0000");
    expect(bank.closingBalance).toBe("300.0000");
    expect(bank.transactionCount).toBe(2);
    expect(r.body.totals.closingBalance).toBe("300.0000");
    const bad = await s.api("/reports/cash-list?from=2026-02-01&to=2026-01-01");
    expect(bad.status).toBe(400);
  });

  it("rekening koran: wajib bankAccountId, bank tak dikenal 404, tanpa baris tetap valid", async () => {
    const need = await s.api("/reports/bank-statement?from=2026-01-01&to=2026-01-31");
    expect(need.status).toBe(400);
    const unknown = await s.api(
      `/reports/bank-statement?bankAccountId=${randomUUID()}&from=2026-01-01&to=2026-01-31`,
    );
    expect(unknown.status).toBe(404);
    const r = await s.api(
      `/reports/bank-statement?bankAccountId=${s.bank}&from=2026-01-01&to=2026-01-31`,
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.bankAccountName).toBe("Bank");
    expect(r.body.rows).toEqual([]);
    expect(r.body.closingBalance).toBe("0.0000");
  });

  it("arus kas per akun sama dengan daftar kas + CSV", async () => {
    const a = await s.api("/reports/cash-flow-by-account?from=2026-01-01&to=2026-01-31");
    const b = await s.api("/reports/cash-list?from=2026-01-01&to=2026-01-31");
    expect(a.status).toBe(200);
    expect(a.body.totals).toEqual(b.body.totals);
    const c = await s.csv("/reports/cash-flow-by-account.csv?from=2026-01-01&to=2026-01-31");
    expect(c.status).toBe(200);
    expect(c.contentType).toContain("text/csv");
    expect(c.disposition).toContain("arus-kas-per-akun");
    expect(c.text.split("\r\n")[0]).toContain("Saldo Akhir");
  });

  it("rekonsiliasi bank: saldo buku per rekening dan tanpa selisih koran", async () => {
    const r = await s.api("/reports/bank-reconciliation?from=2026-01-01&to=2026-01-31");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const bank = (r.body.accounts as any[]).find((x) => x.bankAccountName === "Bank");
    expect(bank.bookBalance).toBe("300.0000");
    expect(bank.statementBalance).toBe("0.0000");
    expect(bank.difference).toBe("-300.0000");
    expect(bank.unreconciledTransactionCount).toBe(2);
    expect(r.body.reconciliations).toEqual([]);
    const c = await s.csv("/reports/bank-reconciliation.csv?from=2026-01-01&to=2026-01-31");
    expect(c.status).toBe(200);
    expect(c.text).toContain("Saldo Buku");
  });

  it("giro mundur: hanya transaksi setelah asOf dalam horizon", async () => {
    const r = await s.api("/reports/postdated-cheques?asOf=2026-12-31&days=30");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.rows).toHaveLength(1);
    expect(r.body.rows[0].date).toBe("2027-01-10");
    expect(r.body.rows[0].amount).toBe("50.0000");
    expect(r.body.rows[0].daysUntilDue).toBe(10);
    const none = await s.api("/reports/postdated-cheques?asOf=2026-12-31&days=5");
    expect(none.body.rows).toHaveLength(0);
    const bad = await s.api("/reports/postdated-cheques?days=abc");
    expect(bad.status).toBe(400);
    const c = await s.csv("/reports/postdated-cheques.csv?asOf=2026-12-31&days=30");
    expect(c.status).toBe(200);
    expect(c.text).toContain("Tanggal Jatuh Tempo");
  });

  it("status transaksi bank: filter RECONCILED/UNRECONCILED + CSV", async () => {
    const all = await s.api("/reports/bank-transaction-status?from=2026-01-01&to=2026-01-31");
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(all.body.totals.transactionCount).toBe(2);
    expect(all.body.totals.unreconciledCount).toBe(2);
    const rec = await s.api(
      "/reports/bank-transaction-status?from=2026-01-01&to=2026-01-31&status=RECONCILED",
    );
    expect(rec.body.rows).toHaveLength(0);
    const unrec = await s.api(
      "/reports/bank-transaction-status?from=2026-01-01&to=2026-01-31&status=UNRECONCILED",
    );
    expect(unrec.body.rows).toHaveLength(2);
    const bad = await s.api(
      "/reports/bank-transaction-status?from=2026-01-01&to=2026-01-31&status=XX",
    );
    expect(bad.status).toBe(400);
    const c = await s.csv("/reports/bank-transaction-status.csv?from=2026-01-01&to=2026-01-31");
    expect(c.status).toBe(200);
    expect(c.text).toContain("UNRECONCILED");
  });

  it("ringkasan pembayaran/penerimaan per bank: hitung per jenis", async () => {
    const r = await s.api("/reports/cash-summary?from=2026-01-01&to=2026-02-28");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const rows = r.body.rows as any[];
    const receipt = rows.find((x) => x.bankAccountName === "Bank" && x.kind === "RECEIPT");
    expect(receipt.count).toBe(1);
    expect(receipt.amount).toBe("500.0000");
    const transferIn = rows.find((x) => x.bankAccountName === "Bank" && x.kind === "TRANSFER_IN");
    expect(transferIn.amount).toBe("300.0000");
    const only = await s.api("/reports/cash-summary?kind=PAYMENT&from=2026-01-01&to=2026-02-28");
    expect((only.body.rows as any[]).every((x) => x.kind === "PAYMENT")).toBe(true);
    const bad = await s.api("/reports/cash-summary?kind=XX");
    expect(bad.status).toBe(400);
  });

  it("rincian pembayaran/penerimaan: baris, akun lawan, total", async () => {
    const r = await s.api("/reports/cash-activity?from=2026-01-01&to=2026-01-31");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.rows).toHaveLength(2);
    expect(r.body.totals.receiptAmount).toBe("500.0000");
    expect(r.body.totals.paymentAmount).toBe("200.0000");
    const contra = r.body.rows.find((x: any) => x.type === "PAYMENT");
    expect(contra.contraAccountCode).toBeTruthy();
    const c = await s.csv("/reports/cash-activity.csv?from=2026-01-01&to=2026-01-31");
    expect(c.status).toBe(200);
    expect(c.text).toContain("Akun Lawan");
  });

  it("kartu stok: wajib itemId, saldo berjalan, CSV", async () => {
    const need = await s.api("/reports/stock-card?from=2026-01-01&to=2026-01-31");
    expect(need.status).toBe(400);
    const r = await s.api(
      `/reports/stock-card?itemId=${s.itemId}&from=2026-01-01&to=2026-01-31`,
    );
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.itemCode).toBe(s.itemCode);
    expect(r.body.rows).toHaveLength(1);
    expect(r.body.openingQty).toBe("0.0000");
    expect(r.body.adjustmentQty).toBe("100.0000");
    expect(r.body.closingQty).toBe("100.0000");
    expect(r.body.closingValue).toBe("5000000.0000");
    expect(r.body.rows[0].runningQty).toBe("100.0000");
    const c = await s.csv(`/reports/stock-card.csv?itemId=${s.itemId}&from=2026-01-01&to=2026-01-31`);
    expect(c.status).toBe(200);
    expect(c.disposition).toContain("kartu-stok");
  });

  it("nilai persediaan: mutasi per periode dan saldo akhir", async () => {
    const r = await s.api("/reports/inventory-value?from=2026-01-01&to=2026-02-28");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const row = (r.body.rows as any[]).find((x) => x.code === s.itemCode);
    expect(row.adjustmentQty).toBe("150.0000");
    expect(row.adjustmentValue).toBe("8000000.0000");
    expect(row.closingQty).toBe("150.0000");
    expect(row.closingValue).toBe("8000000.0000");
    expect(row.averageCost).toBe("53333.3333");
    expect(r.body.totals.closingValue).toBe("8000000.0000");
    const feb = await s.api("/reports/inventory-value?from=2026-02-01&to=2026-02-28");
    const febRow = (feb.body.rows as any[]).find((x) => x.code === s.itemCode);
    expect(febRow.openingQty).toBe("100.0000");
    expect(febRow.openingValue).toBe("5000000.0000");
    const c = await s.csv("/reports/inventory-value.csv?from=2026-01-01&to=2026-02-28");
    expect(c.status).toBe(200);
    expect(c.text).toContain("Saldo Akhir Nilai");
  });

  it("rincian nilai persediaan: baris mutasi + total", async () => {
    const r = await s.api("/reports/inventory-value-detail?from=2026-01-01&to=2026-02-28");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.rows).toHaveLength(2);
    expect(r.body.totals.adjustmentValue).toBe("8000000.0000");
    const c = await s.csv("/reports/inventory-value-detail.csv?from=2026-01-01&to=2026-02-28");
    expect(c.status).toBe(200);
    expect(c.text).toContain("Ref Type");
  });

  it("umur persediaan: kelompok umur per lapisan FIFO, bucket filter, CSV", async () => {
    const r = await s.api("/reports/inventory-aging?asOf=2026-03-31");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.rows).toHaveLength(1);
    const row = r.body.rows[0];
    expect(row.itemCode).toBe(s.itemCode);
    expect(row.buckets["61-90"].qty).toBe("100.0000");
    expect(row.buckets["31-60"].qty).toBe("50.0000");
    expect(row.totalQty).toBe("150.0000");
    expect(row.totalValue).toBe("8000000.0000");
    expect(row.oldestAgeDays).toBe(89);
    const b = await s.api("/reports/inventory-aging?asOf=2026-03-31&bucket=31-60");
    expect((b.body.rows[0] as any).totalQty).toBe("50.0000");
    const bad = await s.api("/reports/inventory-aging?bucket=XX");
    expect(bad.status).toBe(400);
    const c = await s.csv("/reports/inventory-aging.csv?asOf=2026-03-31");
    expect(c.status).toBe(200);
    expect(c.text).toContain("Nilai 61-90");
  });

  it("rincian umur persediaan: satu baris per lapisan", async () => {
    const r = await s.api("/reports/inventory-aging-detail?asOf=2026-03-31");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.rows).toHaveLength(2);
    expect(r.body.totals.qty).toBe("150.0000");
    expect(r.body.totals.value).toBe("8000000.0000");
    const buckets = (r.body.rows as any[]).map((x) => x.bucket).sort();
    expect(buckets).toEqual(["31-60", "61-90"]);
  });

  it("ketersediaan stok: stok dikurangi komitmen + CSV", async () => {
    const r = await s.api("/reports/stock-availability?asOf=2026-03-31");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const row = (r.body.rows as any[]).find((x) => x.itemCode === s.itemCode);
    expect(row.stockQty).toBe("150.0000");
    expect(row.committedQty).toBe("0.0000");
    expect(row.availableQty).toBe("150.0000");
    const unknown = await s.api(`/reports/stock-availability?itemId=${randomUUID()}`);
    expect(unknown.status).toBe(404);
    const c = await s.csv("/reports/stock-availability.csv?asOf=2026-03-31");
    expect(c.status).toBe(200);
    expect(c.text).toContain("Tersedia");
  });
});
