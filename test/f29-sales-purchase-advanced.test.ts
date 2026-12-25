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
    body: { email: `f29${randomUUID()}@example.com`, password: "secret123", companyName: "Lanjutan F29" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

function err(res: { body: any }) {
  return res.body.message ?? res.body.error?.message;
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

describe("F29 salesperson & commission", () => {
  it("CRUD with validation and duplicate detection", async () => {
    const s = await setup();
    const empty = await api(s, "/salespersons");
    expect(empty.status).toBe(200);
    expect(empty.body.data).toEqual([]);

    const missing = await api(s, "/salespersons", { code: "SLS1", name: "" });
    expect(missing.status).toBe(400);
    expect(err(missing)).toBe("code and name required");

    const badPct = await api(s, "/salespersons", { code: "SLS1", name: "Budi", commissionPercent: "150" });
    expect(badPct.status).toBe(400);
    expect(err(badPct)).toBe("commissionPercent cannot exceed 100");

    const negPct = await api(s, "/salespersons", { code: "SLS1", name: "Budi", commissionPercent: "-1" });
    expect(negPct.status).toBe(400);
    expect(err(negPct)).toBe("commissionPercent cannot be negative");

    const created = await api(s, "/salespersons", { code: "sls1", name: "Budi", commissionPercent: "5", phone: "0812" });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.code).toBe("SLS1");
    expect(created.body.commissionPercent).toBe("5.0000");
    expect(created.body.isActive).toBe(true);

    const dup = await api(s, "/salespersons", { code: "SLS1", name: "Lain" });
    expect(dup.status).toBe(400);
    expect(err(dup)).toBe("Salesperson code already exists");

    const upd = await api(s, `/salespersons/${created.body.id}`, { name: "Budi Santoso", commissionPercent: "7.5" }, "PATCH");
    expect(upd.status).toBe(200);
    expect(upd.body.name).toBe("Budi Santoso");
    expect(upd.body.commissionPercent).toBe("7.5000");

    const notFound = await api(s, `/salespersons/${randomUUID()}`, { name: "x" }, "PATCH");
    expect(notFound.status).toBe(404);
    expect(err(notFound)).toBe("Salesperson not found");

    const del = await api(s, `/salespersons/${created.body.id}`, undefined, "DELETE");
    expect(del.status).toBe(200);
    expect((await api(s, "/salespersons")).body.data).toEqual([]);
  });

  it("reports commission from posted invoices", async () => {
    const s = await setup();
    const sp = await api(s, "/salespersons", { code: "S1", name: "Budi", commissionPercent: "10" });
    expect(sp.status).toBe(201);

    const inv = await api(s, "/sales-invoices", {
      date: "2026-12-05", customerName: "PT Maju", salespersonId: sp.body.id,
      lines: [{ description: "Pump", qty: "1", unitPrice: "1000000" }],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    expect(inv.body.salespersonId).toBe(sp.body.id);
    expect(inv.body.salespersonName).toBe("Budi");

    const report = await api(s, "/reports/sales-commission");
    expect(report.status).toBe(200);
    expect(report.body.data.length).toBe(1);
    expect(report.body.data[0].salesperson_id).toBe(sp.body.id);
    expect(report.body.data[0].sales_total).toBe("1000000.0000");
    expect(report.body.data[0].commission_amount).toBe("100000.0000");

    const usedDel = await api(s, `/salespersons/${sp.body.id}`, undefined, "DELETE");
    expect(usedDel.status).toBe(400);
    expect(err(usedDel)).toBe("Salesperson is used by transactions");
  });
});

describe("F29 price tiers", () => {
  it("picks the highest matching tier per quantity for SALES and PURCHASE", async () => {
    const s = await setup();
    const item = await api(s, "/items", { code: "BRG1", name: "Pompa", unit: "PCS", sellingPrice: "5000" });
    expect(item.status, JSON.stringify(item.body)).toBe(201);
    const itemId = item.body.id as string;

    const noTier = await api(s, `/items/${itemId}/price?tierType=SALES&qty=5`);
    expect(noTier.status, JSON.stringify(noTier.body)).toBe(200);
    expect(noTier.body.unitPrice).toBe("5000.0000");
    expect(noTier.body.source).toBe("ITEM");

    const badType = await api(s, "/price-tiers", { itemId, tierType: "OTHER", minQty: "1", unitPrice: "1" });
    expect(badType.status).toBe(400);
    expect(err(badType)).toBe("Invalid price tier type");

    const badQty = await api(s, "/price-tiers", { itemId, tierType: "SALES", minQty: "0", unitPrice: "1" });
    expect(badQty.status).toBe(400);
    expect(err(badQty)).toBe("minQty must be greater than 0");

    const t1 = await api(s, "/price-tiers", { itemId, tierType: "SALES", minQty: "10", unitPrice: "4500" });
    expect(t1.status, JSON.stringify(t1.body)).toBe(201);
    const t2 = await api(s, "/price-tiers", { itemId, tierType: "SALES", minQty: "100", unitPrice: "4000" });
    expect(t2.status).toBe(201);

    const dupTier = await api(s, "/price-tiers", { itemId, tierType: "SALES", minQty: "10", unitPrice: "4400" });
    expect(dupTier.status).toBe(400);
    expect(err(dupTier)).toBe("Price tier already exists for this quantity");

    const pt = await api(s, "/price-tiers", { itemId, tierType: "PURCHASE", minQty: "10", unitPrice: "3000" });
    expect(pt.status).toBe(201);

    const atTier1 = await api(s, `/items/${itemId}/price?tierType=SALES&qty=10`);
    expect(atTier1.body.unitPrice).toBe("4500.0000");
    expect(atTier1.body.source).toBe("TIER");

    const atTier2 = await api(s, `/items/${itemId}/price?tierType=SALES&qty=150`);
    expect(atTier2.body.unitPrice).toBe("4000.0000");
    expect(atTier2.body.source).toBe("TIER");

    const salesBelow = await api(s, `/items/${itemId}/price?tierType=SALES&qty=9`);
    expect(salesBelow.body.unitPrice).toBe("5000.0000");
    expect(salesBelow.body.source).toBe("ITEM");

    const purchase = await api(s, `/items/${itemId}/price?tierType=PURCHASE&qty=10`);
    expect(purchase.body.unitPrice).toBe("3000.0000");
    expect(purchase.body.source).toBe("TIER");

    const purchaseBelow = await api(s, `/items/${itemId}/price?tierType=PURCHASE&qty=5`);
    expect(purchaseBelow.body.source).toBe("NONE");

    const list = await api(s, `/price-tiers?itemId=${itemId}`);
    expect(list.status).toBe(200);
    expect(list.body.data.length).toBe(3);

    const del = await api(s, `/price-tiers/${t1.body.id}`, undefined, "DELETE");
    expect(del.status).toBe(200);
    const afterDel = await api(s, `/items/${itemId}/price?tierType=SALES&qty=10`);
    expect(afterDel.body.unitPrice).toBe("5000.0000");
    expect(afterDel.body.source).toBe("ITEM");

    const delMissing = await api(s, `/price-tiers/${randomUUID()}`, undefined, "DELETE");
    expect(delMissing.status).toBe(404);
    expect(err(delMissing)).toBe("Price tier not found");
  });

  it("rejects item not found and accepts selling price fallback", async () => {
    const s = await setup();
    const missing = await api(s, `/items/${randomUUID()}/price?tierType=SALES&qty=1`);
    expect(missing.status).toBe(404);
    expect(err(missing)).toBe("Item not found");
  });
});

describe("F29 sales discounts", () => {
  it("applies line discount and header discount on sales orders", async () => {
    const s = await setup();
    const badLine = await api(s, "/sales-orders", {
      date: "2026-12-01", customerName: "PT Maju",
      lines: [{ description: "Pump", qty: "1", unitPrice: "1000", discount: "-5" }],
    });
    expect(badLine.status).toBe(400);
    expect(err(badLine)).toBe("discount cannot be negative");

    const overLine = await api(s, "/sales-orders", {
      date: "2026-12-01", customerName: "PT Maju",
      lines: [{ description: "Pump", qty: "1", unitPrice: "1000", discount: "1500" }],
    });
    expect(overLine.status).toBe(400);
    expect(err(overLine)).toBe("discount cannot exceed line amount");

    const badHeader = await api(s, "/sales-orders", {
      date: "2026-12-01", customerName: "PT Maju", discountAmount: "-1",
      lines: [{ description: "Pump", qty: "1", unitPrice: "1000" }],
    });
    expect(badHeader.status).toBe(400);
    expect(err(badHeader)).toBe("discountAmount cannot be negative");

    const overHeader = await api(s, "/sales-orders", {
      date: "2026-12-01", customerName: "PT Maju", discountAmount: "5000",
      lines: [{ description: "Pump", qty: "1", unitPrice: "1000" }],
    });
    expect(overHeader.status).toBe(400);
    expect(err(overHeader)).toBe("discountAmount cannot exceed lines total");

    const so = await api(s, "/sales-orders", {
      date: "2026-12-01", customerName: "PT Maju", discountAmount: "100000",
      lines: [{ description: "Pump", qty: "2", unitPrice: "1000000", discount: "100000" }],
    });
    expect(so.status, JSON.stringify(so.body)).toBe(201);
    expect(so.body.total).toBe("1800000.0000");
    expect(so.body.discountAmount).toBe("100000.0000");

    const detail = await api(s, `/sales-orders/${so.body.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.lines[0].discount).toBe("100000.0000");
    expect(detail.body.total).toBe("1800000.0000");

    const inv = await api(s, "/sales-invoices", {
      date: "2026-12-02", customerName: "PT Maju", discountAmount: "50000",
      lines: [{ description: "Pump", qty: "1", unitPrice: "1000000", discount: "100000" }],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    expect(inv.body.total).toBe("850000.0000");
    expect(inv.body.discountAmount).toBe("50000.0000");

    const invDetail = await api(s, `/sales-invoices/${inv.body.id}`);
    expect(invDetail.status).toBe(200);
    expect(invDetail.body.lines[0].discount).toBe("100000.0000");
  });
});

describe("F29 purchase landed cost & rounding", () => {
  it("adds extra costs and rounding to purchase invoice total and posts balanced journal", async () => {
    const s = await setup();
    const pi = await api(s, "/purchase-invoices", {
      date: "2026-12-03", supplierName: "PT Sumber",
      lines: [{ description: "Pompa", qty: "1", unitPrice: "1000000" }],
      extraCosts: [{ name: "Ongkos Kirim", amount: "50000" }, { name: "Asuransi", amount: "2500" }],
      roundingAmount: "-500",
      taxAmount: "110000",
    });
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);
    expect(pi.body.extraCostTotal).toBe("52500.0000");
    expect(pi.body.roundingAmount).toBe("-500.0000");
    expect(pi.body.total).toBe("1052000.0000");
    expect(pi.body.totalPayable).toBe("1162000.0000");
    expect(pi.body.extraCosts.length).toBe(2);
    expect(pi.body.extraCosts[0].name).toBe("Ongkos Kirim");
    expect(pi.body.extraCosts[0].amount).toBe("50000.0000");

    const list = await api(s, "/purchase-invoices");
    expect(list.status).toBe(200);
    const row = list.body.data.find((x: any) => x.id === pi.body.id);
    expect(row.total).toBe("1052000.0000");
    expect(row.extra_cost_total).toBe("52500.0000");

    const negExtra = await api(s, "/purchase-invoices", {
      date: "2026-12-03", supplierName: "PT Sumber",
      lines: [{ description: "Pompa", qty: "1", unitPrice: "1000000" }],
      extraCosts: [{ name: "Diskon", amount: "-100" }],
    });
    expect(negExtra.status).toBe(400);
    expect(err(negExtra)).toBe("Extra cost amount cannot be negative");

    const zeroTotal = await api(s, "/purchase-invoices", {
      date: "2026-12-03", supplierName: "PT Sumber",
      lines: [{ description: "Pompa", qty: "1", unitPrice: "1000" }],
      roundingAmount: "-1000",
    });
    expect(zeroTotal.status).toBe(400);
    expect(err(zeroTotal)).toBe("Invoice total must be greater than 0");

    const positiveRounding = await api(s, "/purchase-invoices", {
      date: "2026-12-03", supplierName: "PT Sumber",
      lines: [{ description: "Pompa", qty: "1", unitPrice: "1000000" }],
      roundingAmount: "100",
    });
    expect(positiveRounding.status, JSON.stringify(positiveRounding.body)).toBe(201);
    expect(positiveRounding.body.total).toBe("1000100.0000");

    const trial = await api(s, "/reports/trial-balance?dateFrom=2026-12-01&dateTo=2026-12-31");
    expect(trial.status).toBe(200);
    const totalDebit = Number(trial.body.totalDebit);
    const totalCredit = Number(trial.body.totalCredit);
    expect(totalDebit).toBe(totalCredit);
    expect(totalDebit).toBeGreaterThan(0);
  });
});
