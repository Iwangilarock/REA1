// F74: laporan keuangan lanjutan — neraca skontro, rasio keuangan, proyeksi kas,
// fokus keuangan, laba/rugi vs anggaran, data grafik keuangan, plus CSV.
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
  api: (path: string, body?: unknown, method?: string) => Promise<{ status: number; body: any; text: string }>;
  csv: (path: string) => Promise<{ status: number; contentType: string; disposition: string; text: string }>;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f74${randomUUID()}@example.com`, password: "secret123", companyName: "F74 Finance Co" },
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
  return { token, companyId, api, csv };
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

async function postJournal(
  s: Ctx,
  date: string,
  lines: { code: string; debit?: string; credit?: string }[],
  memo = "uji",
) {
  const r = await s.api("/journals", { date, memo, lines });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body;
}

async function accountId(s: Ctx, code: string): Promise<string> {
  const r = await s.api("/accounts");
  const a = (r.body.data as { id: string; code: string }[]).find((x) => x.code === code);
  if (!a) throw new Error(`account ${code} missing`);
  return a.id;
}

// Skema jurnal standar F74:
// - 2026-01-05 setor modal ke Bank 10.000.000
// - 2026-01-03 beli persediaan kredit 2.000.000 (Utang Usaha)
// - 2026-01-10 penjualan kredit 3.000.000 (Piutang Usaha)
// - 2026-01-12 HPP 1.200.000
// - 2026-01-15 beban sewa 400.000 dari Bank
// - 2026-01-20 pelunasan piutang 1.000.000 ke Bank
async function seedStandardJournals(s: Ctx) {
  await postJournal(s, "2026-01-03", [
    { code: "1300", debit: "2000000" },
    { code: "2100", credit: "2000000" },
  ], "Beli persediaan kredit");
  await postJournal(s, "2026-01-05", [
    { code: "1110", debit: "10000000" },
    { code: "3100", credit: "10000000" },
  ], "Setor modal");
  await postJournal(s, "2026-01-10", [
    { code: "1200", debit: "3000000" },
    { code: "4100", credit: "3000000" },
  ], "Penjualan kredit");
  await postJournal(s, "2026-01-12", [
    { code: "5100", debit: "1200000" },
    { code: "1300", credit: "1200000" },
  ], "HPP");
  await postJournal(s, "2026-01-15", [
    { code: "6200", debit: "400000" },
    { code: "1110", credit: "400000" },
  ], "Beban sewa");
  await postJournal(s, "2026-01-20", [
    { code: "1110", debit: "1000000" },
    { code: "1200", credit: "1000000" },
  ], "Pelunasan piutang");
}

beforeAll(async () => {
  const mod = await NestFactory.create(AppModule, { logger: false });
  mod.useGlobalFilters(new DomainErrorFilter());
  await mod.init();
  await mod.listen(0, "127.0.0.1");
  app = mod;
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});

afterAll(async () => {
  await app?.close();
});

describe("F74 laporan keuangan lanjutan", () => {
  it("neraca skontro seimbang + rasio keuangan + fokus keuangan + grafik + CSV", async () => {
    const s = await setup();
    await seedStandardJournals(s);

    // Neraca skontro
    const sk = await s.api("/reports/balance-sheet-skontro?asOf=2026-01-31");
    expect(sk.status, JSON.stringify(sk.body)).toBe(200);
    expect(sk.body.asOf).toBe("2026-01-31");
    expect(sk.body.balanced).toBe(true);
    expect(sk.body.totals.assets).toBe("13400000.0000");
    expect(sk.body.totals.liabilitiesEquity).toBe("13400000.0000");
    const bank = sk.body.assets.find((a: any) => a.code === "1110");
    expect(bank.balance).toBe("10600000.0000");
    expect(sk.body.liabilitiesEquity.find((l: any) => l.code === "2100").balance).toBe("2000000.0000");
    expect(sk.body.liabilitiesEquity.find((l: any) => l.group === "EQUITY" && l.code === "3100").balance).toBe("10000000.0000");
    expect(sk.body.liabilitiesEquity.find((l: any) => l.group === "RETAINED_EARNINGS").balance).toBe("1400000.0000");

    const skCsv = await s.csv("/reports/balance-sheet-skontro.csv?asOf=2026-01-31");
    expect(skCsv.status).toBe(200);
    expect(skCsv.contentType).toContain("text/csv");
    expect(skCsv.disposition).toContain('attachment; filename="balance-sheet-skontro-20260131.csv"');
    const skLines = skCsv.text.trimEnd().split(/\r?\n/);
    expect(csvCols(skLines[0])).toEqual(["Sisi", "Kelompok", "Kode Akun", "Nama Akun", "Saldo"]);
    expect(skLines.some((l) => l.startsWith("PASIVA,EKUITAS,3100,Modal,10000000.0000"))).toBe(true);

    // Rasio keuangan (3 bulan)
    const rt = await s.api("/reports/financial-ratios?from=2026-01-01&to=2026-03-31&granularity=month");
    expect(rt.status, JSON.stringify(rt.body)).toBe(200);
    expect(rt.body.columns.length).toBe(3);
    const jan = rt.body.rows.find((r: any) => r.period === "2026-01");
    expect(jan.currentRatio).toBe("6.7000"); // 13.400.000 / 2.000.000
    expect(jan.quickRatio).toBe("6.3000"); // (13.400.000 - 800.000) / 2.000.000
    expect(jan.cashRatio).toBe("5.3000"); // 10.600.000 / 2.000.000
    expect(Number(jan.debtToAssetPct)).toBeCloseTo((2000000 / 13400000) * 100, 1);
    expect(Number(jan.debtToEquityPct)).toBeCloseTo((2000000 / 11400000) * 100, 1);
    expect(jan.receivableTurnover).toBe("1.5000"); // 3.000.000 / 2.000.000
    expect(jan.inventoryTurnover).toBe("1.5000"); // 1.200.000 / 800.000
    expect(Number(jan.assetTurnover)).toBeCloseTo(3000000 / 13400000, 3);
    expect(jan.grossMarginPct).toBe("60.00"); // (3.000.000 - 1.200.000) / 3.000.000
    expect(Number(jan.netMarginPct)).toBeCloseTo((1400000 / 3000000) * 100, 1);
    expect(Number(jan.roaPct)).toBeCloseTo((1400000 / 13400000) * 100, 1);
    expect(Number(jan.roePct)).toBeCloseTo((1400000 / 11400000) * 100, 1);
    expect(jan.totalAssets).toBe("13400000.0000");
    expect(jan.totalEquity).toBe("11400000.0000");

    const rtCsv = await s.csv("/reports/financial-ratios.csv?from=2026-01-01&to=2026-01-31&granularity=month");
    expect(rtCsv.status).toBe(200);
    expect(rtCsv.disposition).toContain('filename="financial-ratios-2026-01-01-2026-01-31.csv"');
    const rtLines = rtCsv.text.trimEnd().split(/\r?\n/);
    expect(csvCols(rtLines[0])[0]).toBe("Periode");
    expect(csvCols(rtLines[1])[0]).toBe("Jan 2026");
    expect(csvCols(rtLines[1])[3]).toBe("6.7000");

    // Fokus keuangan
    const fk = await s.api("/reports/financial-focus?asOf=2026-01-31");
    expect(fk.status, JSON.stringify(fk.body)).toBe(200);
    expect(fk.body.cashBank).toBe("10600000.0000");
    expect(fk.body.receivables).toBe("2000000.0000");
    expect(fk.body.payables).toBe("2000000.0000");
    expect(fk.body.inventory).toBe("800000.0000");
    expect(fk.body.totalAssets).toBe("13400000.0000");
    expect(fk.body.totalLiabilities).toBe("2000000.0000");
    expect(fk.body.equity).toBe("10000000.0000");
    expect(fk.body.retainedEarnings).toBe("1400000.0000");
    expect(fk.body.totalEquity).toBe("11400000.0000");
    expect(fk.body.netWorth).toBe("11400000.0000");
    expect(fk.body.month.period).toBe("2026-01");
    expect(fk.body.month.revenue).toBe("3000000.0000");
    expect(fk.body.month.expense).toBe("1600000.0000");
    expect(fk.body.month.netIncome).toBe("1400000.0000");
    expect(fk.body.yearToDate.netIncome).toBe("1400000.0000");
    expect(fk.body.ratios.currentRatio).toBe("6.7000");

    const fkCsv = await s.csv("/reports/financial-focus.csv?asOf=2026-01-31");
    expect(fkCsv.status).toBe(200);
    expect(fkCsv.disposition).toContain('filename="financial-focus-20260131.csv"');
    const fkLines = fkCsv.text.trimEnd().split(/\r?\n/);
    expect(csvCols(fkLines[0])).toEqual(["Indikator", "Nilai"]);
    expect(fkLines).toContain("Kas & Bank,10600000.0000");

    // Data grafik keuangan
    const ch = await s.api("/reports/financial-charts?from=2026-01-01&to=2026-03-31&granularity=month");
    expect(ch.status, JSON.stringify(ch.body)).toBe(200);
    expect(ch.body.labels).toEqual(["Jan 2026", "Feb 2026", "Mar 2026"]);
    expect(ch.body.series.assets[0]).toBe("13400000.0000");
    expect(ch.body.series.liabilities[0]).toBe("2000000.0000");
    expect(ch.body.series.netWorth[0]).toBe("11400000.0000");
    expect(ch.body.series.revenue[0]).toBe("3000000.0000");
    expect(ch.body.series.expense[0]).toBe("1600000.0000");
    expect(ch.body.series.netIncome[0]).toBe("1400000.0000");
    expect(ch.body.series.currentRatio[0]).toBe("6.7000");
    expect(ch.body.points.length).toBe(3);

    const chCsv = await s.csv("/reports/financial-charts.csv?from=2026-01-01&to=2026-01-31&granularity=month");
    expect(chCsv.status).toBe(200);
    expect(chCsv.disposition).toContain('filename="financial-charts-2026-01-01-2026-01-31.csv"');
    expect(csvCols(chCsv.text.split(/\r?\n/)[0])[0]).toBe("Periode");
  });

  it("proyeksi kas memakai saldo kas & bank dan jatuh tempo piutang/utang", async () => {
    const s = await setup();
    // Saldo awal kas/bank 5.000.000
    await postJournal(s, "2026-01-05", [
      { code: "1110", debit: "5000000" },
      { code: "3100", credit: "5000000" },
    ], "Modal");
    // Piutang jatuh tempo Jan (lewat dari asOf) 500.000
    const si1 = await s.api("/sales-invoices", {
      date: "2026-01-10",
      dueDate: "2026-01-20",
      customerName: "PT Pelanggan A",
      lines: [{ description: "Jasa Jan", qty: 1, unitPrice: 500000 }],
    });
    expect(si1.status, JSON.stringify(si1.body)).toBe(201);
    // Piutang jatuh tempo Feb 2.000.000
    const si2 = await s.api("/sales-invoices", {
      date: "2026-01-12",
      dueDate: "2026-02-10",
      customerName: "PT Pelanggan A",
      lines: [{ description: "Jasa Feb", qty: 1, unitPrice: 2000000 }],
    });
    expect(si2.status, JSON.stringify(si2.body)).toBe(201);
    // Utang jatuh tempo Feb 800.000
    const pi = await s.api("/purchase-invoices", {
      date: "2026-01-15",
      dueDate: "2026-02-15",
      supplierName: "PT Supplier B",
      lines: [{ description: "Bahan", qty: 1, unitPrice: 800000 }],
    });
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);

    const cp = await s.api("/reports/cash-projection?asOf=2026-01-31&months=3");
    expect(cp.status, JSON.stringify(cp.body)).toBe(200);
    expect(cp.body.opening).toBe("5000000.0000");
    expect(cp.body.months).toBe(3);
    expect(cp.body.rows.map((r: any) => r.month)).toEqual(["2026-01", "2026-02", "2026-03"]);
    expect(cp.body.rows[0].arIn).toBe("500000.0000");
    expect(cp.body.rows[0].apOut).toBe("0.0000");
    expect(cp.body.rows[0].net).toBe("500000.0000");
    expect(cp.body.rows[0].closing).toBe("5500000.0000");
    expect(cp.body.rows[0].arInvoices).toBe(1);
    expect(cp.body.rows[1].arIn).toBe("2000000.0000");
    expect(cp.body.rows[1].apOut).toBe("800000.0000");
    expect(cp.body.rows[1].net).toBe("1200000.0000");
    expect(cp.body.rows[1].closing).toBe("6700000.0000");
    expect(cp.body.rows[2].closing).toBe("6700000.0000");
    expect(cp.body.totals.arIn).toBe("2500000.0000");
    expect(cp.body.totals.apOut).toBe("800000.0000");
    expect(cp.body.totals.net).toBe("1700000.0000");
    expect(cp.body.totals.closing).toBe("6700000.0000");
    expect(cp.body.beyond.ar).toBe("0.0000");
    expect(cp.body.beyond.ap).toBe("0.0000");

    const cpCsv = await s.csv("/reports/cash-projection.csv?asOf=2026-01-31&months=3");
    expect(cpCsv.status).toBe(200);
    expect(cpCsv.disposition).toContain('filename="cash-projection-20260131.csv"');
    const lines = cpCsv.text.trimEnd().split(/\r?\n/);
    expect(csvCols(lines[0])[0]).toBe("Bulan");
    expect(csvCols(lines[1])).toEqual(["2026-01", "Jan 2026", "500000.0000", "0.0000", "500000.0000", "5500000.0000", "1", "0"]);
    expect(lines[lines.length - 1].startsWith("TOTAL,,")).toBe(true);

    // Validasi
    expect((await s.api("/reports/cash-projection")).status).toBe(400);
    expect((await s.api("/reports/cash-projection?asOf=2026-01-31&months=13")).status).toBe(400);
    expect((await s.api("/reports/cash-projection?asOf=2026-01-31&months=abc")).status).toBe(400);
  });

  it("laba rugi perbandingan anggaran + CSV + validasi", async () => {
    const s = await setup();
    await postJournal(s, "2026-01-15", [
      { code: "6200", debit: "400000" },
      { code: "1110", credit: "400000" },
    ], "Beban sewa");
    const sewa = await accountId(s, "6200");
    const budget = await s.api("/budgets", {
      accountId: sewa,
      period: "2026-01",
      amount: "500000",
      memo: "anggaran sewa",
    });
    expect(budget.status, JSON.stringify(budget.body)).toBe(201);

    const r = await s.api("/reports/income-statement-budget?period=2026-01");
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.period).toBe("2026-01");
    expect(r.body.from).toBe("2026-01-01");
    expect(r.body.to).toBe("2026-01-31");
    expect(r.body.revenue).toBe("0.0000");
    expect(r.body.actualExpense).toBe("400000.0000");
    expect(r.body.budgetExpense).toBe("500000.0000");
    expect(r.body.varianceExpense).toBe("100000.0000");
    expect(r.body.varianceExpensePct).toBe("25.00");
    expect(r.body.netIncome).toBe("-400000.0000");
    expect(r.body.rows.length).toBe(1);
    expect(r.body.rows[0].accountCode).toBe("6200");
    expect(r.body.rows[0].budget).toBe("500000.0000");
    expect(r.body.rows[0].actual).toBe("400000.0000");
    expect(r.body.rows[0].variance).toBe("100000.0000");
    expect(r.body.rows[0].variancePct).toBe("25.00");
    expect(r.body.rows[0].overBudget).toBe(false);

    const c = await s.csv("/reports/income-statement-budget.csv?period=2026-01");
    expect(c.status).toBe(200);
    expect(c.contentType).toContain("text/csv");
    expect(c.disposition).toContain('filename="income-statement-budget-2026-01.csv"');
    const lines = c.text.trimEnd().split(/\r?\n/);
    expect(csvCols(lines[0])).toEqual([
      "Kode Akun", "Nama Akun", "Anggaran", "Realisasi", "Selisih", "Selisih (%)", "Melebihi Anggaran",
    ]);
    expect(csvCols(lines[1])[0]).toBe("6200");
    expect(csvCols(lines[1])[2]).toBe("500000.0000");
    expect(lines.some((l) => l.includes("TOTAL ANGGARAN BEBAN 2026-01"))).toBe(true);

    // Validasi
    expect((await s.api("/reports/income-statement-budget")).status).toBe(400);
    expect((await s.api("/reports/income-statement-budget?period=2026-13")).status).toBe(400);
    expect((await s.api("/reports/income-statement-budget?period=2026-02")).body.rows.length).toBe(0);
  });

  it("validasi tanggal & rentang pada endpoint F74", async () => {
    const s = await setup();
    expect((await s.api("/reports/balance-sheet-skontro?asOf=2026-99-99")).status).toBe(400);
    expect((await s.api("/reports/financial-ratios")).status).toBe(400);
    expect((await s.api("/reports/financial-ratios?from=2026-03-01&to=2026-01-01")).status).toBe(400);
    expect((await s.api("/reports/financial-focus")).status).toBe(400);
    expect((await s.api("/reports/financial-charts?from=2026-01-01&to=2026-01-31&granularity=week")).status).toBe(400);
  });
});
