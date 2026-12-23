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
  acc: { inv: string; ap: string; accrued: string; vat: string };
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `u${randomUUID()}@example.com`, password: "secret123", companyName: "Beli Co" },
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
      inv: byCode("1300"),
      ap: byCode("2100"),
      accrued: byCode("2150"),
      vat: byCode("1150"),
    },
  };
}

async function makePo(
  s: Ctx,
  opts: { qty?: string; unitPrice?: string; confirm?: boolean } = {},
): Promise<Record<string, any>> {
  const po = await call("/api/v1/purchase-orders", {
    token: s.token,
    companyId: s.companyId,
    body: {
      date: "2026-01-10",
      supplierName: "Supplier A",
      memo: "PO uji",
      lines: [{ description: "Barang A", qty: opts.qty ?? "10", unitPrice: opts.unitPrice ?? "100" }],
    },
  });
  if (opts.confirm !== false) {
    await call(`/api/v1/purchase-orders/${po.body.id}/confirm`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
  }
  return po.body;
}

async function makeReceipt(s: Ctx, poId: string, qty: string) {
  const po = await call(`/api/v1/purchase-orders/${poId}`, { token: s.token, companyId: s.companyId });
  const lineId = (po.body.lines as { id: string }[])[0].id;
  return call("/api/v1/goods-receipts", {
    token: s.token,
    companyId: s.companyId,
    body: { poId, date: "2026-01-11", lines: [{ poLineId: lineId, qty }] },
  });
}

async function makeInvoice(
  s: Ctx,
  opts: { poId?: string; qty?: string; unitPrice?: string; taxAmount?: string } = {},
) {
  return call("/api/v1/purchase-invoices", {
    token: s.token,
    companyId: s.companyId,
    body: {
      date: "2026-01-12",
      supplierName: "Supplier A",
      poId: opts.poId,
      taxAmount: opts.taxAmount ?? "0",
      memo: "Tagihan uji",
      lines: [
        { description: "Barang A", qty: opts.qty ?? "10", unitPrice: opts.unitPrice ?? "100" },
      ],
    },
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

describe("purchasing full cycle", () => {
  it("PO -> confirm -> receipt -> invoice -> payment yields balanced balance sheet and correct AP", async () => {
    const s = await setup();
    const po = await makePo(s);
    expect(po.number).toBe("PO-000001");
    expect(Number(po.total)).toBe(1000);

    const gr = await makeReceipt(s, po.id, "10");
    expect(gr.status).toBe(201);
    expect(gr.body.number).toBe("GR-000001");
    expect(Number(gr.body.total)).toBe(1000);

    const pi = await makeInvoice(s, { poId: po.id, taxAmount: "110" });
    expect(pi.status).toBe(201);
    expect(pi.body.number).toBe("PI-000001");
    expect(Number(pi.body.total)).toBe(1000);
    expect(Number(pi.body.taxAmount)).toBe(110);

    // Before payment: AP (2100) = 1110, accrued (2150) cleared to 0, VAT input 110, inventory 1000.
    expect(-(await tbBalance(s, "2100")) + 0).toBe(1110);
    expect(await tbBalance(s, "2150")).toBe(0);
    expect(await tbBalance(s, "1150")).toBe(110);
    expect(await tbBalance(s, "1300")).toBe(1000);

    const bs1 = await call("/api/v1/reports/balance-sheet", { token: s.token, companyId: s.companyId });
    expect(bs1.body.balanced).toBe(true);
    expect(Number(bs1.body.liabilities)).toBe(1110);

    const pay = await call("/api/v1/purchase-payments", {
      token: s.token,
      companyId: s.companyId,
      body: { invoiceId: pi.body.id, bankAccountId: s.bank, date: "2026-01-15", amount: "1110", memo: "Pelunasan" },
    });
    expect(pay.status).toBe(201);
    expect(pay.body.number).toBe("PPY-000001");
    expect(pay.body.invoiceStatus).toBe("PAID");

    expect(-(await tbBalance(s, "2100")) + 0).toBe(0);
    const bs2 = await call("/api/v1/reports/balance-sheet", { token: s.token, companyId: s.companyId });
    expect(bs2.body.balanced).toBe(true);
    expect(Number(bs2.body.liabilities)).toBe(0);

    const tb = await call("/api/v1/reports/trial-balance", { token: s.token, companyId: s.companyId });
    expect(tb.body.balanced).toBe(true);
    expect(tb.body.totalDebit).toBe(tb.body.totalCredit);
  });

  it("goods receipt posts Dr Persediaan 1300 / Cr Utang Belum Ditagih 2150", async () => {
    const s = await setup();
    const po = await makePo(s, { qty: "4", unitPrice: "25" });
    const gr = await makeReceipt(s, po.id, "4");
    expect(gr.status).toBe(201);
    const j = await call(`/api/v1/journals/${gr.body.journalId}`, { token: s.token, companyId: s.companyId });
    const lines = j.body.lines as { code: string; debit: string; credit: string }[];
    expect(lines.find((l) => l.code === "1300")!.debit).toBe("100.0000");
    expect(lines.find((l) => l.code === "2150")!.credit).toBe("100.0000");
    expect(j.body.totalDebit).toBe(j.body.totalCredit);
  });

  it("invoice with poId debits Utang Belum Ditagih 2150, VAT 1150 and credits Utang Usaha 2100", async () => {
    const s = await setup();
    const po = await makePo(s);
    await makeReceipt(s, po.id, "10");
    const pi = await makeInvoice(s, { poId: po.id, taxAmount: "110" });
    const j = await call(`/api/v1/journals/${pi.body.journalId}`, { token: s.token, companyId: s.companyId });
    const lines = j.body.lines as { code: string; debit: string; credit: string }[];
    expect(lines.find((l) => l.code === "2150")!.debit).toBe("1000.0000");
    expect(lines.find((l) => l.code === "1150")!.debit).toBe("110.0000");
    expect(lines.find((l) => l.code === "2100")!.credit).toBe("1110.0000");
  });

  it("invoice without poId debits Persediaan 1300", async () => {
    const s = await setup();
    const pi = await makeInvoice(s, { qty: "3", unitPrice: "20", taxAmount: "6" });
    expect(pi.status).toBe(201);
    const j = await call(`/api/v1/journals/${pi.body.journalId}`, { token: s.token, companyId: s.companyId });
    const lines = j.body.lines as { code: string; debit: string; credit: string }[];
    expect(lines.find((l) => l.code === "1300")!.debit).toBe("60.0000");
    expect(lines.find((l) => l.code === "1150")!.debit).toBe("6.0000");
    expect(lines.find((l) => l.code === "2100")!.credit).toBe("66.0000");
  });
});

describe("purchase order rules", () => {
  it("second confirm returns 400", async () => {
    const s = await setup();
    const po = await makePo(s);
    const second = await call(`/api/v1/purchase-orders/${po.id}/confirm`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    expect(second.status).toBe(400);
  });

  it("PATCH only allowed while DRAFT and recomputes total", async () => {
    const s = await setup();
    const po = await makePo(s, { confirm: false });
    const patched = await call(`/api/v1/purchase-orders/${po.id}`, {
      token: s.token,
      companyId: s.companyId,
      method: "PATCH",
      body: {
        supplierName: "Supplier B",
        lines: [{ description: "Barang B", qty: "2", unitPrice: "150" }],
      },
    });
    expect(patched.status).toBe(200);
    expect(patched.body.supplier_name).toBe("Supplier B");
    expect(Number(patched.body.total)).toBe(300);

    await call(`/api/v1/purchase-orders/${po.id}/confirm`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    const afterConfirm = await call(`/api/v1/purchase-orders/${po.id}`, {
      token: s.token,
      companyId: s.companyId,
      method: "PATCH",
      body: { supplierName: "Supplier C" },
    });
    expect(afterConfirm.status).toBe(400);
  });

  it("void purchase order sets VOID and second void returns 400", async () => {
    const s = await setup();
    const po = await makePo(s, { confirm: false });
    const v1 = await call(`/api/v1/purchase-orders/${po.id}/void`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    expect(v1.status).toBe(201);
    expect(v1.body.status).toBe("VOID");
    const v2 = await call(`/api/v1/purchase-orders/${po.id}/void`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    expect(v2.status).toBe(400);
  });
});

describe("goods receipt rules", () => {
  it("receipt on DRAFT purchase order returns 400", async () => {
    const s = await setup();
    const po = await makePo(s, { confirm: false });
    const gr = await makeReceipt(s, po.id, "1");
    expect(gr.status).toBe(400);
  });

  it("receipt exceeding remaining PO qty returns 400", async () => {
    const s = await setup();
    const po = await makePo(s, { qty: "10" });
    const first = await makeReceipt(s, po.id, "6");
    expect(first.status).toBe(201);
    const over = await makeReceipt(s, po.id, "5");
    expect(over.status).toBe(400);
    const overOnFresh = await makeReceipt(s, po.id, "4");
    expect(overOnFresh.status).toBe(201);
  });

  it("void receipt reverses journal and frees PO remaining qty", async () => {
    const s = await setup();
    const po = await makePo(s, { qty: "10" });
    const gr = await makeReceipt(s, po.id, "10");
    expect(await tbBalance(s, "1300")).toBe(1000);
    expect(await tbBalance(s, "2150")).toBe(-1000);

    const v1 = await call(`/api/v1/goods-receipts/${gr.body.id}/void`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    expect(v1.status).toBe(201);
    expect(v1.body.status).toBe("VOID");
    expect(v1.body.reversalNumber).toBeTruthy();

    expect(await tbBalance(s, "1300")).toBe(0);
    expect(await tbBalance(s, "2150")).toBe(0);
    const tb = await call("/api/v1/reports/trial-balance", { token: s.token, companyId: s.companyId });
    expect(tb.body.balanced).toBe(true);

    const again = await makeReceipt(s, po.id, "10");
    expect(again.status).toBe(201);
  });

  it("second void of goods receipt returns 400", async () => {
    const s = await setup();
    const po = await makePo(s);
    const gr = await makeReceipt(s, po.id, "10");
    const v1 = await call(`/api/v1/goods-receipts/${gr.body.id}/void`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    expect(v1.status).toBe(201);
    const v2 = await call(`/api/v1/goods-receipts/${gr.body.id}/void`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    expect(v2.status).toBe(400);
  });
});

describe("purchase invoice rules", () => {
  it("invoice with poId and no goods receipt returns 400", async () => {
    const s = await setup();
    const po = await makePo(s);
    const pi = await makeInvoice(s, { poId: po.id });
    expect(pi.status).toBe(400);
  });

  it("invoice total exceeding received goods value returns 400", async () => {
    const s = await setup();
    const po = await makePo(s, { qty: "10" });
    await makeReceipt(s, po.id, "5");
    const pi = await makeInvoice(s, { poId: po.id, qty: "10", unitPrice: "100" });
    expect(pi.status).toBe(400);
  });
});

describe("purchase payment rules", () => {
  it("payment exceeding remaining invoice balance returns 400", async () => {
    const s = await setup();
    const po = await makePo(s);
    await makeReceipt(s, po.id, "10");
    const pi = await makeInvoice(s, { poId: po.id, taxAmount: "110" });
    const over = await call("/api/v1/purchase-payments", {
      token: s.token,
      companyId: s.companyId,
      body: { invoiceId: pi.body.id, bankAccountId: s.bank, date: "2026-01-15", amount: "1111" },
    });
    expect(over.status).toBe(400);

    const partial = await call("/api/v1/purchase-payments", {
      token: s.token,
      companyId: s.companyId,
      body: { invoiceId: pi.body.id, bankAccountId: s.bank, date: "2026-01-15", amount: "500" },
    });
    expect(partial.status).toBe(201);
    const overRemaining = await call("/api/v1/purchase-payments", {
      token: s.token,
      companyId: s.companyId,
      body: { invoiceId: pi.body.id, bankAccountId: s.bank, date: "2026-01-15", amount: "611" },
    });
    expect(overRemaining.status).toBe(400);
  });

  it("payment with zero or negative amount returns 400", async () => {
    const s = await setup();
    const po = await makePo(s);
    await makeReceipt(s, po.id, "10");
    const pi = await makeInvoice(s, { poId: po.id });
    for (const amount of ["0", "-10"]) {
      const res = await call("/api/v1/purchase-payments", {
        token: s.token,
        companyId: s.companyId,
        body: { invoiceId: pi.body.id, bankAccountId: s.bank, date: "2026-01-15", amount },
      });
      expect(res.status).toBe(400);
    }
  });

  it("paying in full sets invoice status to PAID", async () => {
    const s = await setup();
    const po = await makePo(s);
    await makeReceipt(s, po.id, "10");
    const pi = await makeInvoice(s, { poId: po.id, taxAmount: "110" });
    expect(pi.body.status).toBe("POSTED");

    const partial = await call("/api/v1/purchase-payments", {
      token: s.token,
      companyId: s.companyId,
      body: { invoiceId: pi.body.id, bankAccountId: s.bank, date: "2026-01-15", amount: "500" },
    });
    expect(partial.status).toBe(201);
    expect(partial.body.invoiceStatus).toBe("POSTED");
    const inv1 = await call(`/api/v1/purchase-invoices/${pi.body.id}`, {
      token: s.token,
      companyId: s.companyId,
    });
    expect(inv1.body.status).toBe("POSTED");

    const rest = await call("/api/v1/purchase-payments", {
      token: s.token,
      companyId: s.companyId,
      body: { invoiceId: pi.body.id, bankAccountId: s.bank, date: "2026-01-16", amount: "610" },
    });
    expect(rest.status).toBe(201);
    expect(rest.body.invoiceStatus).toBe("PAID");
    const inv2 = await call(`/api/v1/purchase-invoices/${pi.body.id}`, {
      token: s.token,
      companyId: s.companyId,
    });
    expect(inv2.body.status).toBe("PAID");
    expect(Number(inv2.body.remaining)).toBe(0);
  });

  it("void payment reverses journal and restores invoice status to POSTED", async () => {
    const s = await setup();
    const po = await makePo(s);
    await makeReceipt(s, po.id, "10");
    const pi = await makeInvoice(s, { poId: po.id, taxAmount: "110" });
    const pay = await call("/api/v1/purchase-payments", {
      token: s.token,
      companyId: s.companyId,
      body: { invoiceId: pi.body.id, bankAccountId: s.bank, date: "2026-01-15", amount: "1110" },
    });
    expect(pay.body.invoiceStatus).toBe("PAID");
    expect(-(await tbBalance(s, "2100")) + 0).toBe(0);

    const v = await call(`/api/v1/purchase-payments/${pay.body.id}/void`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    expect(v.status).toBe(201);
    expect(v.body.status).toBe("VOID");
    expect(v.body.invoiceStatus).toBe("POSTED");

    const inv = await call(`/api/v1/purchase-invoices/${pi.body.id}`, {
      token: s.token,
      companyId: s.companyId,
    });
    expect(inv.body.status).toBe("POSTED");
    expect(Number(inv.body.remaining)).toBe(1110);
    expect(-(await tbBalance(s, "2100")) + 0).toBe(1110);

    const tb = await call("/api/v1/reports/trial-balance", { token: s.token, companyId: s.companyId });
    expect(tb.body.balanced).toBe(true);
  });

  it("second void of payment returns 400", async () => {
    const s = await setup();
    const po = await makePo(s);
    await makeReceipt(s, po.id, "10");
    const pi = await makeInvoice(s, { poId: po.id });
    const pay = await call("/api/v1/purchase-payments", {
      token: s.token,
      companyId: s.companyId,
      body: { invoiceId: pi.body.id, bankAccountId: s.bank, date: "2026-01-15", amount: "1000" },
    });
    const v1 = await call(`/api/v1/purchase-payments/${pay.body.id}/void`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    expect(v1.status).toBe(201);
    const v2 = await call(`/api/v1/purchase-payments/${pay.body.id}/void`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    expect(v2.status).toBe(400);
  });
});

describe("purchasing listing & permissions", () => {
  it("lists and fetches purchase documents", async () => {
    const s = await setup();
    const po = await makePo(s);
    const gr = await makeReceipt(s, po.id, "10");
    const pi = await makeInvoice(s, { poId: po.id, taxAmount: "110" });
    const pay = await call("/api/v1/purchase-payments", {
      token: s.token,
      companyId: s.companyId,
      body: { invoiceId: pi.body.id, bankAccountId: s.bank, date: "2026-01-15", amount: "1110" },
    });

    const pos = await call("/api/v1/purchase-orders", { token: s.token, companyId: s.companyId });
    expect(pos.status).toBe(200);
    expect(pos.body.data.length).toBe(1);

    const poDetail = await call(`/api/v1/purchase-orders/${po.id}`, { token: s.token, companyId: s.companyId });
    expect(poDetail.status).toBe(200);
    expect(poDetail.body.lines.length).toBe(1);

    const grs = await call("/api/v1/goods-receipts", { token: s.token, companyId: s.companyId });
    expect(grs.body.data.length).toBe(1);
    const grDetail = await call(`/api/v1/goods-receipts/${gr.body.id}`, {
      token: s.token,
      companyId: s.companyId,
    });
    expect(grDetail.body.lines.length).toBe(1);

    const pis = await call("/api/v1/purchase-invoices", { token: s.token, companyId: s.companyId });
    expect(pis.body.data.length).toBe(1);
    expect(pis.body.data[0].status).toBe("PAID");
    const piDetail = await call(`/api/v1/purchase-invoices/${pi.body.id}`, {
      token: s.token,
      companyId: s.companyId,
    });
    expect(piDetail.body.lines.length).toBe(1);
    expect(piDetail.body.payments.length).toBe(1);

    const pps = await call("/api/v1/purchase-payments", { token: s.token, companyId: s.companyId });
    expect(pps.body.data.length).toBe(1);
    const ppDetail = await call(`/api/v1/purchase-payments/${pay.body.id}`, {
      token: s.token,
      companyId: s.companyId,
    });
    expect(ppDetail.body.number).toBe("PPY-000001");
  });

  it("viewer gets 403 on POST/PATCH purchasing endpoints but can read", async () => {
    const s = await setup();
    const po = await makePo(s, { confirm: false });
    const viewer = await makeViewer(s);

    const read = await call("/api/v1/purchase-orders", { token: viewer, companyId: s.companyId });
    expect(read.status).toBe(200);

    const postPo = await call("/api/v1/purchase-orders", {
      token: viewer,
      companyId: s.companyId,
      body: {
        date: "2026-01-10",
        supplierName: "X",
        lines: [{ description: "A", qty: "1", unitPrice: "1" }],
      },
    });
    expect(postPo.status).toBe(403);

    const patchPo = await call(`/api/v1/purchase-orders/${po.id}`, {
      token: viewer,
      companyId: s.companyId,
      method: "PATCH",
      body: { supplierName: "X" },
    });
    expect(patchPo.status).toBe(403);

    const confirmPo = await call(`/api/v1/purchase-orders/${po.id}/confirm`, {
      token: viewer,
      companyId: s.companyId,
      method: "POST",
    });
    expect(confirmPo.status).toBe(403);

    const gr = await call("/api/v1/goods-receipts", {
      token: viewer,
      companyId: s.companyId,
      body: { poId: po.id, date: "2026-01-11", lines: [] },
    });
    expect(gr.status).toBe(403);

    const pi = await call("/api/v1/purchase-invoices", {
      token: viewer,
      companyId: s.companyId,
      body: {
        date: "2026-01-12",
        supplierName: "X",
        lines: [{ description: "A", qty: "1", unitPrice: "1" }],
      },
    });
    expect(pi.status).toBe(403);

    const pp = await call("/api/v1/purchase-payments", {
      token: viewer,
      companyId: s.companyId,
      body: { invoiceId: po.id, bankAccountId: s.bank, date: "2026-01-12", amount: "1" },
    });
    expect(pp.status).toBe(403);
  });
});
