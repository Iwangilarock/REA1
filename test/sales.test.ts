import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";
import { getDb } from "../src/db.js";
import { hashToken } from "../src/auth/auth.service.js";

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
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

interface Ctx {
  token: string;
  companyId: string;
  bank: string;
  acc: { ar: string; accrued: string; vat: string; revenue: string };
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `u${randomUUID()}@example.com`, password: "secret123", companyName: "Jual Co" },
  });
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const accounts = await call("/api/v1/accounts", { token, companyId });
  const byCode = (code: string) => (accounts.body.data as { id: string; code: string }[]).find((a) => a.code === code)!.id;
  const banks = await call("/api/v1/bank-accounts", { token, companyId });
  const bank = (banks.body.data as { id: string; name: string }[]).find((b) => b.name === "Bank")!.id;
  return {
    token,
    companyId,
    bank,
    acc: {
      ar: byCode("1200"),
      accrued: byCode("1190"),
      vat: byCode("2110"),
      revenue: byCode("4100"),
    },
  };
}

async function makeSo(
  s: Ctx,
  opts: { qty?: string; unitPrice?: string; confirm?: boolean } = {},
): Promise<Record<string, any>> {
  const so = await call("/api/v1/sales-orders", {
    token: s.token,
    companyId: s.companyId,
    body: {
      date: "2026-02-10",
      customerName: "Pelanggan A",
      memo: "SO uji",
      lines: [{ description: "Barang A", qty: opts.qty ?? "10", unitPrice: opts.unitPrice ?? "100" }],
    },
  });
  if (opts.confirm !== false) {
    await call(`/api/v1/sales-orders/${so.body.id}/confirm`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
  }
  return so.body;
}

async function makeDelivery(s: Ctx, soId: string, qty: string) {
  const so = await call(`/api/v1/sales-orders/${soId}`, { token: s.token, companyId: s.companyId });
  const lineId = (so.body.lines as { id: string }[])[0].id;
  return call("/api/v1/deliveries", {
    token: s.token,
    companyId: s.companyId,
    body: { soId, date: "2026-02-11", lines: [{ soLineId: lineId, qty }] },
  });
}

async function makeInvoice(
  s: Ctx,
  opts: { soId?: string; qty?: string; unitPrice?: string; taxAmount?: string } = {},
) {
  return call("/api/v1/sales-invoices", {
    token: s.token,
    companyId: s.companyId,
    body: {
      date: "2026-02-12",
      customerName: "Pelanggan A",
      soId: opts.soId,
      taxAmount: opts.taxAmount ?? "0",
      memo: "Faktur uji",
      lines: [
        { description: "Barang A", qty: opts.qty ?? "10", unitPrice: opts.unitPrice ?? "100" },
      ],
    },
  });
}

async function makeReceipt(s: Ctx, invoiceId: string, amount: string) {
  return call("/api/v1/sales-receipts", {
    token: s.token,
    companyId: s.companyId,
    body: { invoiceId, bankAccountId: s.bank, date: "2026-02-15", amount, memo: "Pelunasan" },
  });
}

async function tbBalance(s: Ctx, code: string): Promise<number> {
  const tb = await call("/api/v1/reports/trial-balance", { token: s.token, companyId: s.companyId });
  const line = (tb.body.lines as { code: string; balance: string }[]).find((l) => l.code === code)!;
  return Number(line.balance);
}

async function makeViewer(s: Ctx): Promise<string> {
  const db = await getDb();
  const email = `viewer${randomUUID()}@example.com`;
  const userId = randomUUID();
  await db.query(`INSERT INTO users (id, email, password_hash) VALUES ($1,$2,$3)`, [userId, email, "x"]);
  await db.query(`INSERT INTO memberships (company_id, user_id, role) VALUES ($1,$2,'VIEWER')`, [s.companyId, userId]);
  const token = "viewer-" + randomUUID();
  await db.query(`INSERT INTO sessions (id, user_id, token_hash) VALUES ($1,$2,$3)`, [
    randomUUID(),
    userId,
    hashToken(token),
  ]);
  return token;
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

describe("sales full cycle", () => {
  it("SO -> confirm -> delivery -> invoice -> receipt yields balanced balance sheet and correct AR", async () => {
    const s = await setup();
    const so = await makeSo(s);
    expect(so.number).toBe("SO-000001");
    expect(Number(so.total)).toBe(1000);

    const d = await makeDelivery(s, so.id, "10");
    expect(d.status).toBe(201);
    expect(d.body.number).toBe("DO-000001");
    expect(Number(d.body.total)).toBe(1000);

    const si = await makeInvoice(s, { soId: so.id, taxAmount: "110" });
    expect(si.status).toBe(201);
    expect(si.body.number).toBe("SI-000001");
    expect(Number(si.body.total)).toBe(1000);
    expect(Number(si.body.taxAmount)).toBe(110);

    // Before receipt: AR 1200 = 1110, accrued 1190 cleared to 0, VAT out 2110 = 110, revenue 4100 = 1000.
    expect(await tbBalance(s, "1200")).toBe(1110);
    expect(await tbBalance(s, "1190")).toBe(0);
    expect(await tbBalance(s, "2110")).toBe(-110);
    expect(await tbBalance(s, "4100")).toBe(-1000);

    const bs1 = await call("/api/v1/reports/balance-sheet", { token: s.token, companyId: s.companyId });
    expect(bs1.body.balanced).toBe(true);

    const sr = await makeReceipt(s, si.body.id, "1110");
    expect(sr.status).toBe(201);
    expect(sr.body.number).toBe("SPY-000001");
    expect(sr.body.invoiceStatus).toBe("PAID");

    expect(await tbBalance(s, "1200")).toBe(0);
    const bs2 = await call("/api/v1/reports/balance-sheet", { token: s.token, companyId: s.companyId });
    expect(bs2.body.balanced).toBe(true);

    const tb = await call("/api/v1/reports/trial-balance", { token: s.token, companyId: s.companyId });
    expect(tb.body.balanced).toBe(true);
    expect(tb.body.totalDebit).toBe(tb.body.totalCredit);
  });

  it("delivery posts Dr Piutang Belum Ditagih 1190 / Cr Pendapatan Penjualan 4100", async () => {
    const s = await setup();
    const so = await makeSo(s, { qty: "4", unitPrice: "25" });
    const d = await makeDelivery(s, so.id, "4");
    expect(d.status).toBe(201);
    const j = await call(`/api/v1/journals/${d.body.journalId}`, { token: s.token, companyId: s.companyId });
    const lines = j.body.lines as { code: string; debit: string; credit: string }[];
    expect(lines.find((l) => l.code === "1190")!.debit).toBe("100.0000");
    expect(lines.find((l) => l.code === "4100")!.credit).toBe("100.0000");
    expect(j.body.totalDebit).toBe(j.body.totalCredit);
  });

  it("invoice with soId debits Piutang Usaha 1200, credits Piutang Belum Ditagih 1190 and PPN Keluaran 2110", async () => {
    const s = await setup();
    const so = await makeSo(s);
    await makeDelivery(s, so.id, "10");
    const si = await makeInvoice(s, { soId: so.id, taxAmount: "110" });
    const j = await call(`/api/v1/journals/${si.body.journalId}`, { token: s.token, companyId: s.companyId });
    const lines = j.body.lines as { code: string; debit: string; credit: string }[];
    expect(lines.find((l) => l.code === "1200")!.debit).toBe("1110.0000");
    expect(lines.find((l) => l.code === "1190")!.credit).toBe("1000.0000");
    expect(lines.find((l) => l.code === "2110")!.credit).toBe("110.0000");
  });

  it("invoice without soId debits Piutang Usaha 1200 and credits Pendapatan Penjualan 4100", async () => {
    const s = await setup();
    const si = await makeInvoice(s, { qty: "3", unitPrice: "20", taxAmount: "6" });
    expect(si.status).toBe(201);
    const j = await call(`/api/v1/journals/${si.body.journalId}`, { token: s.token, companyId: s.companyId });
    const lines = j.body.lines as { code: string; debit: string; credit: string }[];
    expect(lines.find((l) => l.code === "1200")!.debit).toBe("66.0000");
    expect(lines.find((l) => l.code === "4100")!.credit).toBe("60.0000");
    expect(lines.find((l) => l.code === "2110")!.credit).toBe("6.0000");
  });

  it("receipt posts Dr bank / Cr Piutang Usaha 1200", async () => {
    const s = await setup();
    const so = await makeSo(s);
    await makeDelivery(s, so.id, "10");
    const si = await makeInvoice(s, { soId: so.id, taxAmount: "110" });
    const sr = await makeReceipt(s, si.body.id, "1110");
    expect(sr.status).toBe(201);
    const j = await call(`/api/v1/journals/${sr.body.journalId}`, { token: s.token, companyId: s.companyId });
    const lines = j.body.lines as { code: string; debit: string; credit: string }[];
    expect(lines.find((l) => l.code === "1110")!.debit).toBe("1110.0000");
    expect(lines.find((l) => l.code === "1200")!.credit).toBe("1110.0000");
  });
});

describe("sales order rules", () => {
  it("second confirm returns 400", async () => {
    const s = await setup();
    const so = await makeSo(s);
    const second = await call(`/api/v1/sales-orders/${so.id}/confirm`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    expect(second.status).toBe(400);
  });

  it("PATCH only allowed while DRAFT and recomputes total", async () => {
    const s = await setup();
    const so = await makeSo(s, { confirm: false });
    const patched = await call(`/api/v1/sales-orders/${so.id}`, {
      token: s.token,
      companyId: s.companyId,
      method: "PATCH",
      body: {
        customerName: "Pelanggan B",
        lines: [{ description: "Barang B", qty: "2", unitPrice: "150" }],
      },
    });
    expect(patched.status).toBe(200);
    expect(patched.body.customer_name).toBe("Pelanggan B");
    expect(Number(patched.body.total)).toBe(300);

    await call(`/api/v1/sales-orders/${so.id}/confirm`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    const afterConfirm = await call(`/api/v1/sales-orders/${so.id}`, {
      token: s.token,
      companyId: s.companyId,
      method: "PATCH",
      body: { customerName: "Pelanggan C" },
    });
    expect(afterConfirm.status).toBe(400);
  });

  it("void sales order sets VOID and second void returns 400", async () => {
    const s = await setup();
    const so = await makeSo(s, { confirm: false });
    const v1 = await call(`/api/v1/sales-orders/${so.id}/void`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    expect(v1.status).toBe(201);
    expect(v1.body.status).toBe("VOID");
    const v2 = await call(`/api/v1/sales-orders/${so.id}/void`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    expect(v2.status).toBe(400);
  });
});

describe("delivery rules", () => {
  it("delivery on DRAFT sales order returns 400", async () => {
    const s = await setup();
    const so = await makeSo(s, { confirm: false });
    const d = await makeDelivery(s, so.id, "1");
    expect(d.status).toBe(400);
  });

  it("delivery exceeding remaining SO qty returns 400", async () => {
    const s = await setup();
    const so = await makeSo(s, { qty: "10" });
    const first = await makeDelivery(s, so.id, "6");
    expect(first.status).toBe(201);
    const over = await makeDelivery(s, so.id, "5");
    expect(over.status).toBe(400);
    const rest = await makeDelivery(s, so.id, "4");
    expect(rest.status).toBe(201);
  });

  it("void delivery reverses journal, frees SO remaining qty and second void returns 400", async () => {
    const s = await setup();
    const so = await makeSo(s, { qty: "10" });
    const d = await makeDelivery(s, so.id, "10");
    expect(await tbBalance(s, "1190")).toBe(1000);
    expect(await tbBalance(s, "4100")).toBe(-1000);

    const v1 = await call(`/api/v1/deliveries/${d.body.id}/void`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    expect(v1.status).toBe(201);
    expect(v1.body.status).toBe("VOID");
    expect(v1.body.reversalNumber).toBeTruthy();

    expect(await tbBalance(s, "1190")).toBe(0);
    expect(await tbBalance(s, "4100")).toBe(0);
    const tb = await call("/api/v1/reports/trial-balance", { token: s.token, companyId: s.companyId });
    expect(tb.body.balanced).toBe(true);

    const again = await makeDelivery(s, so.id, "10");
    expect(again.status).toBe(201);

    const v2 = await call(`/api/v1/deliveries/${d.body.id}/void`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    expect(v2.status).toBe(400);
  });
});

describe("sales invoice rules", () => {
  it("invoice with soId and no delivery returns 400", async () => {
    const s = await setup();
    const so = await makeSo(s);
    const si = await makeInvoice(s, { soId: so.id });
    expect(si.status).toBe(400);
  });

  it("invoice total exceeding delivered goods value returns 400", async () => {
    const s = await setup();
    const so = await makeSo(s, { qty: "10" });
    await makeDelivery(s, so.id, "5");
    const si = await makeInvoice(s, { soId: so.id, qty: "10", unitPrice: "100" });
    expect(si.status).toBe(400);
  });

  it("void invoice blocked while receipts exist, then allowed; second void 400", async () => {
    const s = await setup();
    const so = await makeSo(s);
    await makeDelivery(s, so.id, "10");
    const si = await makeInvoice(s, { soId: so.id, taxAmount: "110" });
    const sr = await makeReceipt(s, si.body.id, "500");
    expect(sr.status).toBe(201);

    const blocked = await call(`/api/v1/sales-invoices/${si.body.id}/void`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    expect(blocked.status).toBe(400);

    await call(`/api/v1/sales-receipts/${sr.body.id}/void`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    const ok = await call(`/api/v1/sales-invoices/${si.body.id}/void`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    expect(ok.status).toBe(201);
    expect(ok.body.status).toBe("VOID");
    const again = await call(`/api/v1/sales-invoices/${si.body.id}/void`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    expect(again.status).toBe(400);
  });
});

describe("sales receipt rules", () => {
  it("receipt exceeding remaining invoice balance records overpayment", async () => {
    const s = await setup();
    const so = await makeSo(s);
    await makeDelivery(s, so.id, "10");
    const si = await makeInvoice(s, { soId: so.id, taxAmount: "110" });

    const partial = await makeReceipt(s, si.body.id, "500");
    expect(partial.status).toBe(201);
    const overRemaining = await makeReceipt(s, si.body.id, "611");
    expect(overRemaining.status).toBe(201);
    expect(overRemaining.body.overpayment).toBe("1.0000");
    expect(overRemaining.body.invoiceStatus).toBe("PAID");

    const afterPaid = await makeReceipt(s, si.body.id, "1");
    expect(afterPaid.status).toBe(400);
  });

  it("receipt with zero or negative amount returns 400", async () => {
    const s = await setup();
    const so = await makeSo(s);
    await makeDelivery(s, so.id, "10");
    const si = await makeInvoice(s, { soId: so.id });
    for (const amount of ["0", "-10"]) {
      const res = await makeReceipt(s, si.body.id, amount);
      expect(res.status).toBe(400);
    }
  });

  it("paying in full sets invoice status to PAID; partial keeps POSTED", async () => {
    const s = await setup();
    const so = await makeSo(s);
    await makeDelivery(s, so.id, "10");
    const si = await makeInvoice(s, { soId: so.id, taxAmount: "110" });
    expect(si.body.status).toBe("POSTED");

    const partial = await makeReceipt(s, si.body.id, "500");
    expect(partial.status).toBe(201);
    expect(partial.body.invoiceStatus).toBe("POSTED");
    const inv1 = await call(`/api/v1/sales-invoices/${si.body.id}`, {
      token: s.token,
      companyId: s.companyId,
    });
    expect(inv1.body.status).toBe("POSTED");
    expect(Number(inv1.body.remaining)).toBe(610);

    const rest = await makeReceipt(s, si.body.id, "610");
    expect(rest.status).toBe(201);
    expect(rest.body.invoiceStatus).toBe("PAID");
    const inv2 = await call(`/api/v1/sales-invoices/${si.body.id}`, {
      token: s.token,
      companyId: s.companyId,
    });
    expect(inv2.body.status).toBe("PAID");
    expect(Number(inv2.body.remaining)).toBe(0);
  });

  it("void receipt reverses journal, restores invoice status to POSTED and second void returns 400", async () => {
    const s = await setup();
    const so = await makeSo(s);
    await makeDelivery(s, so.id, "10");
    const si = await makeInvoice(s, { soId: so.id, taxAmount: "110" });
    const sr = await makeReceipt(s, si.body.id, "1110");
    expect(sr.body.invoiceStatus).toBe("PAID");
    expect(await tbBalance(s, "1200")).toBe(0);

    const v = await call(`/api/v1/sales-receipts/${sr.body.id}/void`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    expect(v.status).toBe(201);
    expect(v.body.status).toBe("VOID");
    expect(v.body.invoiceStatus).toBe("POSTED");

    const inv = await call(`/api/v1/sales-invoices/${si.body.id}`, {
      token: s.token,
      companyId: s.companyId,
    });
    expect(inv.body.status).toBe("POSTED");
    expect(Number(inv.body.remaining)).toBe(1110);
    expect(await tbBalance(s, "1200")).toBe(1110);

    const tb = await call("/api/v1/reports/trial-balance", { token: s.token, companyId: s.companyId });
    expect(tb.body.balanced).toBe(true);

    const v2 = await call(`/api/v1/sales-receipts/${sr.body.id}/void`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    expect(v2.status).toBe(400);
  });
});

describe("sales listing & permissions", () => {
  it("lists and fetches sales documents", async () => {
    const s = await setup();
    const so = await makeSo(s);
    const d = await makeDelivery(s, so.id, "10");
    const si = await makeInvoice(s, { soId: so.id, taxAmount: "110" });
    const sr = await makeReceipt(s, si.body.id, "1110");

    const sos = await call("/api/v1/sales-orders", { token: s.token, companyId: s.companyId });
    expect(sos.status).toBe(200);
    expect(sos.body.data.length).toBe(1);

    const soDetail = await call(`/api/v1/sales-orders/${so.id}`, { token: s.token, companyId: s.companyId });
    expect(soDetail.status).toBe(200);
    expect(soDetail.body.lines.length).toBe(1);
    expect(soDetail.body.deliveries.length).toBe(1);
    expect(Number(soDetail.body.lines[0].remaining_qty)).toBe(0);

    const dos = await call("/api/v1/deliveries", { token: s.token, companyId: s.companyId });
    expect(dos.body.data.length).toBe(1);
    expect(dos.body.data[0].so_number).toBe("SO-000001");
    const doDetail = await call(`/api/v1/deliveries/${d.body.id}`, { token: s.token, companyId: s.companyId });
    expect(doDetail.body.lines.length).toBe(1);

    const sis = await call("/api/v1/sales-invoices", { token: s.token, companyId: s.companyId });
    expect(sis.body.data.length).toBe(1);
    expect(sis.body.data[0].status).toBe("PAID");
    const siDetail = await call(`/api/v1/sales-invoices/${si.body.id}`, {
      token: s.token,
      companyId: s.companyId,
    });
    expect(siDetail.body.lines.length).toBe(1);
    expect(siDetail.body.receipts.length).toBe(1);

    const srs = await call("/api/v1/sales-receipts", { token: s.token, companyId: s.companyId });
    expect(srs.body.data.length).toBe(1);
    const srDetail = await call(`/api/v1/sales-receipts/${sr.body.id}`, {
      token: s.token,
      companyId: s.companyId,
    });
    expect(srDetail.body.number).toBe("SPY-000001");
  });

  it("viewer gets 403 on POST/PATCH sales endpoints but can read", async () => {
    const s = await setup();
    const so = await makeSo(s, { confirm: false });
    const viewer = await makeViewer(s);

    const read = await call("/api/v1/sales-orders", { token: viewer, companyId: s.companyId });
    expect(read.status).toBe(200);

    const postSo = await call("/api/v1/sales-orders", {
      token: viewer,
      companyId: s.companyId,
      body: {
        date: "2026-02-10",
        customerName: "X",
        lines: [{ description: "A", qty: "1", unitPrice: "1" }],
      },
    });
    expect(postSo.status).toBe(403);

    const patchSo = await call(`/api/v1/sales-orders/${so.id}`, {
      token: viewer,
      companyId: s.companyId,
      method: "PATCH",
      body: { customerName: "X" },
    });
    expect(patchSo.status).toBe(403);

    const confirmSo = await call(`/api/v1/sales-orders/${so.id}/confirm`, {
      token: viewer,
      companyId: s.companyId,
      method: "POST",
    });
    expect(confirmSo.status).toBe(403);

    const doPost = await call("/api/v1/deliveries", {
      token: viewer,
      companyId: s.companyId,
      body: { soId: so.id, date: "2026-02-11", lines: [] },
    });
    expect(doPost.status).toBe(403);

    const siPost = await call("/api/v1/sales-invoices", {
      token: viewer,
      companyId: s.companyId,
      body: {
        date: "2026-02-12",
        customerName: "X",
        lines: [{ description: "A", qty: "1", unitPrice: "1" }],
      },
    });
    expect(siPost.status).toBe(403);

    const srPost = await call("/api/v1/sales-receipts", {
      token: viewer,
      companyId: s.companyId,
      body: { invoiceId: so.id, bankAccountId: s.bank, date: "2026-02-12", amount: "1" },
    });
    expect(srPost.status).toBe(403);
  });
});
