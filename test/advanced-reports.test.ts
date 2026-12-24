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
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

async function setup() {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `adv${randomUUID()}@example.com`, password: "secret123", companyName: "Lanjut Co" },
  });
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  return { token, companyId };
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

describe("F25.3 advanced reports", () => {
  it("purchases per supplier + date format DD/MM/YYYY", async () => {
    const s = await setup();
    const inv = await call("/api/v1/purchase-invoices", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-03-01",
        supplierName: "Supplier A",
        taxAmount: "0",
        lines: [{ description: "Bahan", qty: "2", unitPrice: "150" }],
      },
    });
    expect(inv.status).toBe(201);

    const rep = await call("/api/v1/reports/purchases-by-supplier?from=2026-03-01&to=2026-03-31", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(rep.status).toBe(200);
    expect(rep.body.rows).toHaveLength(1);
    expect(rep.body.rows[0].supplier).toBe("Supplier A");
    expect(rep.body.rows[0].total).toBe("300.0000");
    expect(rep.body.totals.total).toBe("300.0000");

    const saved = await call("/api/v1/settings", {
      token: s.token,
      companyId: s.companyId,
      method: "PUT",
      body: { dateFormat: "DD/MM/YYYY" },
    });
    expect(saved.status).toBe(200);
    expect(saved.body.dateFormat).toBe("DD/MM/YYYY");

    const so = await call("/api/v1/sales-orders", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-03-02",
        customerName: "Pelanggan A",
        lines: [{ description: "Barang A", qty: "4", unitPrice: "100" }],
      },
    });
    expect(so.status).toBe(201);
    await call(`/api/v1/sales-orders/${so.body.id}/confirm`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    const pending = await call("/api/v1/reports/unprocessed-sales-orders?from=2026-03-01&to=2026-03-31", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(pending.status).toBe(200);
    expect(pending.body.dateFormat).toBe("DD/MM/YYYY");
    expect(pending.body.rows).toHaveLength(1);
    expect(pending.body.rows[0].dateDisplay).toBe("02/03/2026");
    expect(pending.body.rows[0].remainingQty).toBe("4.0000");
  });

  it("gross profit by category + unprocessed delivery qty", async () => {
    const s = await setup();
    const wh = await call("/api/v1/warehouses", { token: s.token, companyId: s.companyId, body: { name: "Gudang" } });
    const cat = await call("/api/v1/categories", {
      token: s.token,
      companyId: s.companyId,
      body: { kind: "ITEM", name: "Kategori A" },
    });
    expect(cat.status, JSON.stringify(cat.body)).toBe(201);
    const itemA = await call("/api/v1/items", {
      token: s.token,
      companyId: s.companyId,
      body: { code: "A1", name: "Barang A", unit: "PCS", sellingPrice: "200", categoryId: cat.body.id },
    });
    const itemB = await call("/api/v1/items", {
      token: s.token,
      companyId: s.companyId,
      body: { code: "B1", name: "Barang B", unit: "PCS", sellingPrice: "300" },
    });
    expect(itemA.status, JSON.stringify(itemA.body)).toBe(201);
    expect(itemB.status, JSON.stringify(itemB.body)).toBe(201);

    const po = await call("/api/v1/purchase-orders", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-04-01",
        supplierName: "Supplier A",
        lines: [
          { description: "Barang A", qty: "10", unitPrice: "100", itemId: itemA.body.id },
          { description: "Barang B", qty: "10", unitPrice: "150", itemId: itemB.body.id },
        ],
      },
    });
    expect(po.status).toBe(201);
    await call(`/api/v1/purchase-orders/${po.body.id}/confirm`, { token: s.token, companyId: s.companyId, method: "POST" });
    const poDetail = await call(`/api/v1/purchase-orders/${po.body.id}`, { token: s.token, companyId: s.companyId });
    const poLines = poDetail.body.lines as { id: string }[];
    const gr = await call("/api/v1/goods-receipts", {
      token: s.token,
      companyId: s.companyId,
      body: {
        poId: po.body.id,
        date: "2026-04-02",
        lines: poLines.map((l) => ({ poLineId: l.id, qty: "10", warehouseId: wh.body.id })),
      },
    });
    expect(gr.status, JSON.stringify(gr.body)).toBe(201);

    const so = await call("/api/v1/sales-orders", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-04-05",
        customerName: "Pelanggan A",
        lines: [
          { description: "Barang A", qty: "4", unitPrice: "200", itemId: itemA.body.id },
          { description: "Barang B", qty: "2", unitPrice: "300", itemId: itemB.body.id },
        ],
      },
    });
    expect(so.status).toBe(201);
    await call(`/api/v1/sales-orders/${so.body.id}/confirm`, { token: s.token, companyId: s.companyId, method: "POST" });
    const soDetail = await call(`/api/v1/sales-orders/${so.body.id}`, { token: s.token, companyId: s.companyId });
    const soLineA = (soDetail.body.lines as { id: string; itemId?: string; item_id?: string }[]).find(
      (l) => (l.itemId ?? l.item_id) === itemA.body.id,
    )!;
    expect(soLineA).toBeTruthy();
    const doRes = await call("/api/v1/deliveries", {
      token: s.token,
      companyId: s.companyId,
      body: {
        soId: so.body.id,
        date: "2026-04-06",
        lines: [{ soLineId: soLineA.id, qty: "3", warehouseId: wh.body.id }],
      },
    });
    expect(doRes.status, JSON.stringify(doRes.body)).toBe(201);

    const gp = await call("/api/v1/reports/gross-profit-by-category?from=2026-04-01&to=2026-04-30", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(gp.status, JSON.stringify(gp.body)).toBe(200);
    const catRow = (gp.body.rows as { categoryName: string; revenue: string; cogs: string; grossProfit: string }[]).find(
      (r) => r.categoryName === "Kategori A",
    )!;
    expect(catRow.revenue).toBe("600.0000");
    expect(catRow.cogs).toBe("300.0000");
    expect(catRow.grossProfit).toBe("300.0000");
    expect(gp.body.rows).toHaveLength(1);
    expect(gp.body.totals.revenue).toBe("600.0000");
    expect(gp.body.totals.cogs).toBe("300.0000");
    expect(gp.body.totals.grossProfit).toBe("300.0000");

    const dq = await call("/api/v1/reports/unprocessed-delivery-qty?from=2026-04-01&to=2026-04-30", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(dq.status).toBe(200);
    expect(dq.body.rows).toHaveLength(2);
    const rowA = (dq.body.rows as { itemCode: string; orderedQty: string; deliveredQty: string; remainingQty: string }[]).find(
      (r) => r.itemCode === "A1",
    )!;
    expect(rowA.orderedQty).toBe("4.0000");
    expect(rowA.deliveredQty).toBe("3.0000");
    expect(rowA.remainingQty).toBe("1.0000");
    expect(dq.body.totals.remainingQty).toBe("3.0000");
  });

  it("profit after tax + project profit loss", async () => {
    const s = await setup();
    const acc = await call("/api/v1/accounts", { token: s.token, companyId: s.companyId });
    const tax = (acc.body.data as { id: string; code: string }[]).find((a) => a.code === "2200")!.id;
    const mk = await call("/api/v1/accounts", {
      token: s.token,
      companyId: s.companyId,
      body: { code: "6910", name: "Beban Pajak Penghasilan", type: "EXPENSE" },
    });
    expect(mk.status, JSON.stringify(mk.body)).toBe(201);
    const taxExp = mk.body.id as string;

    const j = await call("/api/v1/journals", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-05-10",
        memo: "Penjualan + beban pajak",
        lines: [
          { code: "1110", debit: "1000", credit: "0" },
          { code: "4100", debit: "0", credit: "1000" },
          { code: "6910", debit: "100", credit: "0" },
          { code: "1110", debit: "0", credit: "100" },
        ],
      },
    });
    expect(j.status, JSON.stringify(j.body)).toBe(201);
    expect(tax).toBeTruthy();

    const pat = await call("/api/v1/reports/profit-after-tax?from=2026-05-01&to=2026-05-31", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(pat.status, JSON.stringify(pat.body)).toBe(200);
    expect(pat.body.revenue).toBe("1000.0000");
    expect(pat.body.expense).toBe("100.0000");
    expect(pat.body.taxExpense).toBe("100.0000");
    expect(pat.body.profitBeforeTax).toBe("1000.0000");
    expect(pat.body.profitAfterTax).toBe("900.0000");
    expect(pat.body.taxLines).toHaveLength(1);
    expect(taxExp).toBeTruthy();

    const wh = await call("/api/v1/warehouses", { token: s.token, companyId: s.companyId, body: { name: "Gudang" } });
    const proj = await call("/api/v1/contractor/projects", {
      token: s.token,
      companyId: s.companyId,
      body: {
        name: "Proyek Gedung",
        customerName: "PT Klien",
        contractNo: "K-9",
        startDate: "2026-05-01",
        endDate: "2026-06-30",
        warehouseId: wh.body.id,
      },
    });
    expect(proj.status, JSON.stringify(proj.body)).toBe(201);
    const jp = await call("/api/v1/journals", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-05-12",
        memo: "Proyek",
        lines: [
          { code: "1110", debit: "500", credit: "0", projectId: proj.body.id },
          { code: "4100", debit: "0", credit: "500", projectId: proj.body.id },
          { code: "6100", debit: "200", credit: "0", projectId: proj.body.id },
          { code: "1110", debit: "0", credit: "200", projectId: proj.body.id },
        ],
      },
    });
    expect(jp.status, JSON.stringify(jp.body)).toBe(201);
    const ppl = await call("/api/v1/reports/project-profit-loss?from=2026-05-01&to=2026-05-31", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(ppl.status, JSON.stringify(ppl.body)).toBe(200);
    expect(ppl.body.rows).toHaveLength(1);
    expect(ppl.body.rows[0].name).toBe("Proyek Gedung");
    expect(ppl.body.rows[0].revenue).toBe("500.0000");
    expect(ppl.body.rows[0].expense).toBe("200.0000");
    expect(ppl.body.rows[0].profit).toBe("300.0000");
  });

  it("csv export works for all new reports", async () => {
    const s = await setup();
    for (const name of [
      "purchases-by-supplier",
      "gross-profit-by-category",
      "profit-after-tax",
      "unprocessed-sales-orders",
      "unprocessed-delivery-qty",
      "project-profit-loss",
    ]) {
      const r = await fetch(`${base}/api/v1/reports/export?report=${name}&from=2026-01-01&to=2026-12-31`, {
        headers: { Authorization: `Bearer ${s.token}`, "X-Company-Id": s.companyId },
      });
      expect(r.status, name).toBe(200);
      const txt = await r.text();
      expect(txt.length, name).toBeGreaterThan(0);
    }
  });
});
