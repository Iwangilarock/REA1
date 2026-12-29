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
let base = "";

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

interface OwnerCtx {
  token: string;
  companyId: string;
  api: (path: string, opts?: { body?: unknown; method?: string }) => ReturnType<typeof call>;
}

async function setup(): Promise<OwnerCtx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f116-${randomUUID()}@example.com`, password: "secret123", companyName: "F116 Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const api = (path: string, opts: { body?: unknown; method?: string } = {}) =>
    call(`/api/v1${path}`, {
      token,
      companyId,
      body: opts.body,
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    });
  return { token, companyId, api };
}

type OpApi = (path: string, opts?: { body?: unknown; method?: string }) => ReturnType<typeof call>;

async function makeOperator(s: OwnerCtx): Promise<OpApi> {
  const group = await s.api("/access-groups", { body: { name: "Ops F116" } });
  expect(group.status, JSON.stringify(group.body)).toBe(201);
  const perms = await s.api(`/access-groups/${group.body.id}/permissions`, {
    method: "PUT",
    body: {
      permissions: {
        journals: true,
        sales: true,
        purchasing: true,
        inventory: true,
        cash: true,
        "fixed-assets": true,
      },
    },
  });
  expect(perms.status, JSON.stringify(perms.body)).toBe(200);
  const email = `op-${randomUUID()}@example.com`;
  const reg = await call("/api/v1/auth/register", {
    body: { email, password: "secret123", companyName: "Op Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const invite = await s.api(`/companies/${s.companyId}/users`, {
    body: { email, role: "OPERATOR", groupId: group.body.id },
  });
  expect(invite.status, JSON.stringify(invite.body)).toBe(201);
  const login = await call("/api/v1/auth/login", {
    body: { email, password: "secret123", companyId: s.companyId },
  });
  expect(login.status, JSON.stringify(login.body)).toBe(201);
  const token = login.body.token as string;
  return (path: string, opts: { body?: unknown; method?: string } = {}) =>
    call(`/api/v1${path}`, {
      token,
      companyId: s.companyId,
      body: opts.body,
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    });
}

const ALL_TYPES = [
  "journal",
  "sales_order",
  "sales_delivery",
  "sales_invoice",
  "sales_receipt",
  "sales_return",
  "purchase_order",
  "purchase_receipt",
  "purchase_invoice",
  "purchase_payment",
  "purchase_return",
  "stock_adjustment",
  "stock_transfer",
  "stock_opname",
  "cash_bank",
  "fixed_asset",
  "sales_quote",
  "price_adjustment",
  "purchase_requisition",
  "work_order",
  "material_issue",
  "finished_goods_receipt",
];

async function enable(s: OwnerCtx, entityTypes: string[]) {
  const r = await s.api("/approval-setting", {
    method: "PUT",
    body: { enabled: true, entityTypes },
  });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
}

async function approve(s: OwnerCtx, approvalId: string) {
  const r = await s.api(`/approvals/${approvalId}/approve`, { body: {} });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  expect(r.body.status).toBe("APPROVED");
  expect(r.body.entityId).toBeTruthy();
  return r.body as { id: string; entityId: string; journalId: string | null };
}

async function createItem(s: OwnerCtx, code = "BRG-F116") {
  const r = await s.api("/items", { body: { code, name: `Barang ${code}`, unit: "PCS", sellingPrice: "5000" } });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string };
}

async function createWarehouse(s: OwnerCtx, name: string) {
  const r = await s.api("/warehouses", { body: { name } });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body as { id: string };
}

async function bankIds(s: OwnerCtx) {
  const r = await s.api("/bank-accounts");
  expect(r.status).toBe(200);
  const data = r.body.data as { id: string; name: string; balance: string }[];
  const byName = (n: string) => data.find((b) => b.name === n)!;
  return { bank: byName("Bank").id, kas: byName("Kas").id };
}

async function bankBalance(s: OwnerCtx, id: string): Promise<number> {
  const r = await s.api("/bank-accounts");
  return Number((r.body.data as { id: string; balance: string }[]).find((b) => b.id === id)!.balance);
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

describe("F116: persetujuan untuk seluruh jenis transaksi", () => {
  it("setting menyediakan 16 jenis transaksi dan menolak jenis tak dikenal", async () => {
    const s = await setup();
    const setting = await s.api("/approval-setting");
    expect(setting.status).toBe(200);
    expect(setting.body.availableEntityTypes).toEqual(ALL_TYPES);

    const bad = await s.api("/approval-setting", {
      method: "PUT",
      body: { enabled: true, entityTypes: ["sales_delivery", "tidak_ada"] },
    });
    expect(bad.status).toBe(400);
    expect(bad.body.message).toContain("Unknown entityType");
  });

  it("pengiriman penjualan & penerimaan pembayaran penjualan menunggu persetujuan", async () => {
    const s = await setup();
    const op = await makeOperator(s);
    const { bank } = await bankIds(s);

    const so = await s.api("/sales-orders", {
      body: {
        date: "2026-05-01",
        customerName: "PT Antre",
        lines: [{ description: "Barang", qty: "2", unitPrice: "1000" }],
      },
    });
    expect(so.status, JSON.stringify(so.body)).toBe(201);
    const confirm = await s.api(`/sales-orders/${so.body.id}/confirm`, { method: "POST" });
    expect(confirm.status, JSON.stringify(confirm.body)).toBe(201);
    const soDetail = await s.api(`/sales-orders/${so.body.id}`);
    const soLineId = soDetail.body.lines[0].id as string;

    await enable(s, ["sales_delivery"]);
    const deliveryBody = {
      soId: so.body.id,
      date: "2026-05-02",
      lines: [{ soLineId, qty: "2" }],
    };
    const reqDelivery = await op("/deliveries", { body: deliveryBody });
    expect(reqDelivery.status, JSON.stringify(reqDelivery.body)).toBe(201);
    expect(reqDelivery.body).toEqual({ approvalId: expect.any(String), status: "PENDING" });
    expect((await s.api("/deliveries")).body.data.length).toBe(0);

    const okDelivery = await approve(s, reqDelivery.body.approvalId);
    const deliveries = await s.api("/deliveries");
    expect(deliveries.body.data.some((d: any) => d.id === okDelivery.entityId)).toBe(true);

    // validation catches missing fields before creating an approval request
    const badDelivery = await op("/deliveries", { body: { date: "2026-05-02", lines: [] } });
    expect(badDelivery.status).toBe(400);

    // sales receipt
    const inv = await s.api("/sales-invoices", {
      body: {
        date: "2026-05-03",
        customerName: "PT Antre",
        taxAmount: "0",
        lines: [{ description: "Barang", qty: "2", unitPrice: "1000" }],
      },
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    await enable(s, ["sales_receipt"]);
    const before = await bankBalance(s, bank);
    const reqReceipt = await op("/sales-receipts", {
      body: { invoiceId: inv.body.id, bankAccountId: bank, date: "2026-05-04", amount: "2000" },
    });
    expect(reqReceipt.status, JSON.stringify(reqReceipt.body)).toBe(201);
    expect(reqReceipt.body.status).toBe("PENDING");
    expect(await bankBalance(s, bank)).toBe(before);
    expect((await s.api("/sales-receipts")).body.data.length).toBe(0);

    const okReceipt = await approve(s, reqReceipt.body.approvalId);
    expect(await bankBalance(s, bank)).toBe(before + 2000);
    expect((await s.api("/sales-receipts")).body.data.some((r: any) => r.id === okReceipt.entityId)).toBe(true);
  });

  it("penyesuaian, pemindahan stok & posting stok opname menunggu persetujuan", async () => {
    const s = await setup();
    const op = await makeOperator(s);
    const item = await createItem(s);
    const wh1 = await createWarehouse(s, "Gudang A");
    const wh2 = await createWarehouse(s, "Gudang B");

    // initial stock 10 via direct adjustment (owner bypasses approval)
    const init = await s.api("/item-adjustments", {
      body: { date: "2026-05-01", itemId: item.id, warehouseId: wh1.id, qty: "10", unitCost: "1000" },
    });
    expect(init.status, JSON.stringify(init.body)).toBe(201);

    const stockAt = async (warehouseId: string) => {
      const r = await s.api(`/reports/stock?itemId=${item.id}&warehouseId=${warehouseId}`);
      expect(r.status).toBe(200);
      return Number(r.body.data[0]?.qty ?? 0);
    };

    await enable(s, ["stock_adjustment"]);
    const reqAdj = await op("/item-adjustments", {
      body: { date: "2026-05-02", itemId: item.id, warehouseId: wh1.id, qty: "15", unitCost: "1000" },
    });
    expect(reqAdj.status, JSON.stringify(reqAdj.body)).toBe(201);
    expect(reqAdj.body).toEqual({ approvalId: expect.any(String), status: "PENDING" });
    expect(await stockAt(wh1.id)).toBe(10);
    const okAdj = await approve(s, reqAdj.body.approvalId);
    expect(okAdj.journalId).toBeTruthy();
    expect(await stockAt(wh1.id)).toBe(15);

    await enable(s, ["stock_transfer"]);
    const reqTransfer = await op("/item-transfers", {
      body: {
        date: "2026-05-03",
        itemId: item.id,
        fromWarehouseId: wh1.id,
        toWarehouseId: wh2.id,
        qty: "4",
      },
    });
    expect(reqTransfer.status, JSON.stringify(reqTransfer.body)).toBe(201);
    expect(reqTransfer.body.status).toBe("PENDING");
    expect(await stockAt(wh2.id)).toBe(0);
    const okTransfer = await approve(s, reqTransfer.body.approvalId);
    expect(await stockAt(wh1.id)).toBe(11);
    expect(await stockAt(wh2.id)).toBe(4);
    const transfers = await s.api("/item-transfers");
    expect(transfers.body.data.some((t: any) => t.id === okTransfer.entityId)).toBe(true);

    // stock opname: create + count allowed, posting gated
    const opn = await s.api("/stock-opnames", {
      body: { date: "2026-05-04", warehouseId: wh1.id, itemIds: [item.id] },
    });
    expect(opn.status, JSON.stringify(opn.body)).toBe(201);
    const counted = await s.api(`/stock-opnames/${opn.body.id}/count`, {
      body: { lines: [{ itemId: item.id, countedQty: "9" }] },
    });
    expect(counted.status, JSON.stringify(counted.body)).toBe(201);

    await enable(s, ["stock_opname"]);
    const reqPost = await op(`/stock-opnames/${opn.body.id}/post`, { body: {} });
    expect(reqPost.status, JSON.stringify(reqPost.body)).toBe(201);
    expect(reqPost.body).toEqual({ approvalId: expect.any(String), status: "PENDING" });
    expect((await s.api(`/stock-opnames/${opn.body.id}`)).body.status).toBe("DRAFT");
    expect(await stockAt(wh1.id)).toBe(11);

    const okPost = await approve(s, reqPost.body.approvalId);
    expect(okPost.journalId).toBeTruthy();
    const posted = await s.api(`/stock-opnames/${opn.body.id}`);
    expect(posted.body.status).toBe("POSTED");
    expect(await stockAt(wh1.id)).toBe(9);
  });

  it("transaksi kas/bank dan aset tetap menunggu persetujuan", async () => {
    const s = await setup();
    const op = await makeOperator(s);
    const { bank, kas } = await bankIds(s);

    await enable(s, ["cash_bank"]);
    const reqReceipt = await op("/cash-receipts", {
      body: { bankAccountId: bank, date: "2026-05-01", amount: "50000", contraAccountCode: "4100", memo: "Masuk" },
    });
    expect(reqReceipt.status, JSON.stringify(reqReceipt.body)).toBe(201);
    expect(reqReceipt.body).toEqual({ approvalId: expect.any(String), status: "PENDING" });
    expect(await bankBalance(s, bank)).toBe(0);
    const okReceipt = await approve(s, reqReceipt.body.approvalId);
    expect(okReceipt.journalId).toBeTruthy();
    expect(await bankBalance(s, bank)).toBe(50000);
    const tx = await s.api("/cash-transactions");
    expect(tx.body.data.some((t: any) => t.id === okReceipt.entityId && t.type === "RECEIPT")).toBe(true);

    const reqTransfer = await op("/cash-transfers", {
      body: { fromBankAccountId: bank, toBankAccountId: kas, date: "2026-05-02", amount: "10000" },
    });
    expect(reqTransfer.status, JSON.stringify(reqTransfer.body)).toBe(201);
    expect(reqTransfer.body.status).toBe("PENDING");
    await approve(s, reqTransfer.body.approvalId);
    expect(await bankBalance(s, bank)).toBe(40000);
    expect(await bankBalance(s, kas)).toBe(10000);

    const reqPayment = await op("/cash-payments", {
      body: { bankAccountId: bank, date: "2026-05-03", amount: "5000", contraAccountCode: "6900", memo: "Keluar" },
    });
    expect(reqPayment.status, JSON.stringify(reqPayment.body)).toBe(201);
    expect(reqPayment.body.status).toBe("PENDING");
    await approve(s, reqPayment.body.approvalId);
    expect(await bankBalance(s, bank)).toBe(35000);

    await enable(s, ["fixed_asset"]);
    const reqAsset = await op("/fixed-assets", {
      body: {
        name: "Mesin Antre",
        acquisitionDate: "2026-05-05",
        cost: "12000000",
        salvageValue: "0",
        usefulLifeMonths: 12,
        method: "SL",
      },
    });
    expect(reqAsset.status, JSON.stringify(reqAsset.body)).toBe(201);
    expect(reqAsset.body).toEqual({ approvalId: expect.any(String), status: "PENDING" });
    expect((await s.api("/fixed-assets")).body.data.length).toBe(0);
    const okAsset = await approve(s, reqAsset.body.approvalId);
    expect(okAsset.journalId).toBeTruthy();
    const asset = await s.api(`/fixed-assets/${okAsset.entityId}`);
    expect(asset.status, JSON.stringify(asset.body)).toBe(200);
    expect(asset.body.name).toBe("Mesin Antre");
  });

  it("penerimaan/pembayaran pembelian dan retur penjualan/pembelian menunggu persetujuan", async () => {
    const s = await setup();
    const op = await makeOperator(s);
    const { bank } = await bankIds(s);

    // PO + goods receipt
    const po = await s.api("/purchase-orders", {
      body: {
        date: "2026-05-01",
        supplierName: "Supplier Antre",
        lines: [{ description: "Barang", qty: "5", unitPrice: "10000" }],
      },
    });
    expect(po.status, JSON.stringify(po.body)).toBe(201);
    await s.api(`/purchase-orders/${po.body.id}/confirm`, { method: "POST" });
    const poDetail = await s.api(`/purchase-orders/${po.body.id}`);
    const poLineId = poDetail.body.lines[0].id as string;

    await enable(s, ["purchase_receipt", "purchase_payment", "sales_return", "purchase_return"]);
    const reqGr = await op("/goods-receipts", {
      body: { poId: po.body.id, date: "2026-05-02", lines: [{ poLineId, qty: "5" }] },
    });
    expect(reqGr.status, JSON.stringify(reqGr.body)).toBe(201);
    expect(reqGr.body).toEqual({ approvalId: expect.any(String), status: "PENDING" });
    expect((await s.api("/goods-receipts")).body.data.length).toBe(0);
    const okGr = await approve(s, reqGr.body.approvalId);
    expect((await s.api("/goods-receipts")).body.data.some((g: any) => g.id === okGr.entityId)).toBe(true);

    // purchase payment
    const pi = await s.api("/purchase-invoices", {
      body: {
        date: "2026-05-03",
        supplierName: "Supplier Antre",
        taxAmount: "0",
        lines: [{ description: "Barang", qty: "1", unitPrice: "100000" }],
      },
    });
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);
    const reqPay = await op("/purchase-payments", {
      body: { invoiceId: pi.body.id, bankAccountId: bank, date: "2026-05-04", amount: "50000" },
    });
    expect(reqPay.status, JSON.stringify(reqPay.body)).toBe(201);
    expect(reqPay.body.status).toBe("PENDING");
    expect(await bankBalance(s, bank)).toBe(0);
    const okPay = await approve(s, reqPay.body.approvalId);
    expect(okPay.journalId).toBeTruthy();
    expect(await bankBalance(s, bank)).toBe(-50000);
    expect((await s.api("/purchase-payments")).body.data.some((p: any) => p.id === okPay.entityId)).toBe(true);

    // sales return
    const si = await s.api("/sales-invoices", {
      body: {
        date: "2026-05-05",
        customerName: "PT Retur",
        taxAmount: "0",
        lines: [{ description: "Barang", qty: "1", unitPrice: "100000" }],
      },
    });
    expect(si.status, JSON.stringify(si.body)).toBe(201);
    const reqSr = await op("/sales-returns", {
      body: {
        invoiceId: si.body.id,
        date: "2026-05-06",
        lines: [{ description: "Retur", qty: "1", unitPrice: "100000" }],
      },
    });
    expect(reqSr.status, JSON.stringify(reqSr.body)).toBe(201);
    expect(reqSr.body).toEqual({ approvalId: expect.any(String), status: "PENDING" });
    const okSr = await approve(s, reqSr.body.approvalId);
    expect(okSr.journalId).toBeTruthy();
    expect((await s.api(`/sales-returns/${okSr.entityId}`)).status).toBe(200);

    // purchase return (goods)
    const pi2 = await s.api("/purchase-invoices", {
      body: {
        date: "2026-05-07",
        supplierName: "Supplier Retur",
        taxAmount: "0",
        lines: [{ description: "Barang", qty: "1", unitPrice: "100000" }],
      },
    });
    expect(pi2.status, JSON.stringify(pi2.body)).toBe(201);
    const reqPr = await op("/purchase-returns", {
      body: {
        invoiceId: pi2.body.id,
        date: "2026-05-08",
        lines: [{ description: "Retur beli", qty: "1", unitPrice: "100000" }],
      },
    });
    expect(reqPr.status, JSON.stringify(reqPr.body)).toBe(201);
    expect(reqPr.body).toEqual({ approvalId: expect.any(String), status: "PENDING" });
    const okPr = await approve(s, reqPr.body.approvalId);
    expect(okPr.journalId).toBeTruthy();
    expect((await s.api(`/purchase-returns/${okPr.entityId}`)).status).toBe(200);
  });
});
