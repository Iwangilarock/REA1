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

async function call(path: string, opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.companyId) headers["X-Company-Id"] = opts.companyId;
  const method = opts.method ?? (opts.body ? "POST" : "GET");
  const res = await fetch(base + path, { method, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

interface Ctx {
  token: string;
  companyId: string;
  warehouseId: string;
  itemId: string;
}

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f41${randomUUID()}@example.com`, password: "secret123", companyName: "F41 Checkin Trade Portal" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const token = reg.body.token as string;
  const companyId = reg.body.company.id as string;
  const wh = await call("/api/v1/warehouses", { token, companyId, body: { name: "Gudang Utama" } });
  expect(wh.status, JSON.stringify(wh.body)).toBe(201);
  const warehouseId = wh.body.id as string;
  const item = await call("/api/v1/items", {
    token, companyId,
    body: { code: "TP-1", name: "Produk Trade Portal", unit: "PCS", sellingPrice: "75000" },
  });
  expect(item.status, JSON.stringify(item.body)).toBe(201);
  return { token, companyId, warehouseId, itemId: item.body.id as string };
}

function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});

afterAll(async () => {
  await app.close();
});

describe("F41 Checkin & Trade Portal", () => {
  it("Checkin penjualan: buat dengan salesperson + transaksi, filter, validasi", async () => {
    const s = await setup();
    const sp = await api(s, "/salespersons", { code: "SP1", name: "Budi Sales" });
    expect(sp.status, JSON.stringify(sp.body)).toBe(201);

    const noCustomer = await api(s, "/sales-checkins", {
      salesName: "Budi Sales", customerName: "  ", checkedAt: "2026-06-01T08:30:00Z",
    });
    expect(noCustomer.status).toBe(400);

    const badSp = await api(s, "/sales-checkins", {
      salesId: randomUUID(), customerName: "Toko A",
    });
    expect(badSp.status).toBe(404);

    const created = await api(s, "/sales-checkins", {
      salesId: sp.body.id,
      customerName: "Toko Sumber Rejeki",
      address: "Jl. Merdeka 10, Jakarta",
      phone: "08123456789",
      contactName: "Pak Andi",
      branch: "Jakarta",
      checkedAt: "2026-06-01T08:30:00Z",
      photoUrl: "https://example.com/toko.jpg",
      note: "Kunjungan rutin",
      transactions: [
        { docType: "SALES_ORDER", docNumber: "SO-000001", amount: "150000" },
        { docType: "INVOICE", docNumber: "SI-000002", amount: 250000 },
      ],
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.salesName).toBe("Budi Sales");
    expect(created.body.customerName).toBe("Toko Sumber Rejeki");
    expect(created.body.branch).toBe("Jakarta");
    expect(created.body.transactions).toHaveLength(2);
    expect(created.body.transactions[0].amount).toBe("150000.0000");

    const second = await api(s, "/sales-checkins", {
      salesName: "Budi Sales",
      customerName: "Toko Maju",
      checkedAt: "2026-06-02T09:00:00Z",
      transactions: [],
    });
    expect(second.status, JSON.stringify(second.body)).toBe(201);

    const got = await api(s, `/sales-checkins/${created.body.id}`);
    expect(got.status).toBe(200);
    expect(got.body.id).toBe(created.body.id);

    const list = await api(s, "/sales-checkins");
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(2);
    expect(list.body.data[0].customerName).toBe("Toko Maju");

    const filtered = await api(s, "/sales-checkins?dateFrom=2026-06-01&dateTo=2026-06-01");
    expect(filtered.status).toBe(200);
    expect(filtered.body.data).toHaveLength(1);
    expect(filtered.body.data[0].customerName).toBe("Toko Sumber Rejeki");

    const bySales = await api(s, `/sales-checkins?salesId=${sp.body.id}&q=Rejeki`);
    expect(bySales.status).toBe(200);
    expect(bySales.body.data).toHaveLength(1);

    const missing = await api(s, `/sales-checkins/${randomUUID()}`);
    expect(missing.status).toBe(404);
  });

  it("Trade Portal: portal, katalog, produk+stok, agen, pesanan, bukti bayar, proses ke Sales Order", async () => {
    const s = await setup();
    // stok 10
    const adj = await api(s, "/item-adjustments", {
      itemId: s.itemId, warehouseId: s.warehouseId, date: "2026-06-01", qty: "10", unitCost: "50000",
    });
    expect(adj.status, JSON.stringify(adj.body)).toBe(201);

    const portal = await api(s, "/trade-portals", {
      shopName: "Toko Grosir Sumber Jaya",
      description: "Portal B2B",
      warehouseId: s.warehouseId,
      paymentCash: true,
      paymentTempo: false,
    });
    expect(portal.status, JSON.stringify(portal.body)).toBe(201);
    expect(portal.body.slug).toBe("toko-grosir-sumber-jaya");
    expect(portal.body.paymentTempo).toBe(false);

    const dup = await api(s, "/trade-portals", { shopName: "Toko Grosir Sumber Jaya" });
    expect(dup.status).toBe(409);

    const updated = await api(s, `/trade-portals/${portal.body.id}`, {
      description: "Portal B2B grosir",
      paymentTempo: true,
    }, "PUT");
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    expect(updated.body.paymentTempo).toBe(true);

    const cat = await api(s, `/trade-portals/${portal.body.id}/catalogs`, { name: "Elektronik" });
    expect(cat.status, JSON.stringify(cat.body)).toBe(201);

    // produk dengan harga default sellingPrice 75000
    const prod = await api(s, `/trade-portals/${portal.body.id}/products`, {
      catalogId: cat.body.id, itemId: s.itemId,
    });
    expect(prod.status, JSON.stringify(prod.body)).toBe(201);
    expect(prod.body.price).toBe("75000.0000");
    expect(prod.body.stockQty).toBe("10.0000");

    const dupProd = await api(s, `/trade-portals/${portal.body.id}/products`, {
      catalogId: cat.body.id, itemId: s.itemId,
    });
    expect(dupProd.status).toBe(409);

    const agent = await api(s, `/trade-portals/${portal.body.id}/agents`, {
      name: "Reseller A", email: "reseller@example.com", phone: "0811"
    });
    expect(agent.status, JSON.stringify(agent.body)).toBe(201);
    expect(agent.body.status).toBe("INVITED");
    expect(agent.body.inviteCode).toBeTruthy();

    // login dengan kode undangan → ACTIVE
    const login = await api(s, `/trade-portal/${portal.body.slug}/login`, { inviteCode: agent.body.inviteCode });
    expect(login.status, JSON.stringify(login.body)).toBe(201);
    expect(login.body.agent.status).toBe("ACTIVE");
    expect(login.body.portal.slug).toBe(portal.body.slug);

    const badLogin = await api(s, `/trade-portal/${portal.body.slug}/login`, { inviteCode: "XXXX" });
    expect(badLogin.status).toBe(404);

    // katalog publik dengan stok live
    const shop = await api(s, `/trade-portal/${portal.body.slug}`);
    expect(shop.status, JSON.stringify(shop.body)).toBe(200);
    expect(shop.body.products).toHaveLength(1);
    expect(shop.body.products[0].stockQty).toBe("10.0000");

    // stok kurang
    const overStock = await api(s, `/trade-portal/${portal.body.slug}/orders`, {
      agentId: agent.body.id, paymentType: "CASH",
      items: [{ itemId: s.itemId, qty: 11 }],
    });
    expect(overStock.status).toBe(400);
    expect(String(overStock.body.message)).toMatch(/Insufficient stock/);

    // pesanan CASH → PENDING_PAYMENT
    const order = await api(s, `/trade-portal/${portal.body.slug}/orders`, {
      agentId: agent.body.id, date: "2026-06-03", paymentType: "CASH",
      note: "Kirim cepat",
      items: [{ itemId: s.itemId, qty: 2 }],
    });
    expect(order.status, JSON.stringify(order.body)).toBe(201);
    expect(order.body.number).toMatch(/^TPO/);
    expect(order.body.status).toBe("PENDING_PAYMENT");
    expect(order.body.total).toBe("150000.0000");
    expect(order.body.lines).toHaveLength(1);
    expect(order.body.lines[0].itemCode).toBe("TP-1");

    // belum bisa konfirmasi sebelum upload bukti
    const confirmEarly = await api(s, `/trade-portal-orders/${order.body.id}/confirm`, {}, "POST");
    expect(confirmEarly.status).toBe(400);

    const pay = await api(s, `/trade-portal-orders/${order.body.id}/payment`, {
      paymentProof: "bukti-transfer-001.jpg", paymentNote: "Transfer BCA",
    });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);
    expect(pay.body.status).toBe("PENDING_CONFIRM");

    const confirm = await api(s, `/trade-portal-orders/${order.body.id}/confirm`, {}, "POST");
    expect(confirm.status, JSON.stringify(confirm.body)).toBe(201);
    expect(confirm.body.status).toBe("CONFIRMED");

    const so = await api(s, `/trade-portal-orders/${order.body.id}/create-sales-order`, {}, "POST");
    expect(so.status, JSON.stringify(so.body)).toBe(201);
    expect(so.body.order.status).toBe("COMPLETED");
    expect(so.body.order.salesOrderId).toBeTruthy();
    expect(so.body.salesOrder.number).toMatch(/^SO/);
    expect(so.body.salesOrder.total).toBe("150000.0000");
    expect(so.body.salesOrder.customerName).toBe("Reseller A");

    // sudah ada SO → tidak bisa dibuat lagi
    const again = await api(s, `/trade-portal-orders/${order.body.id}/create-sales-order`, {}, "POST");
    expect(again.status).toBe(400);

    const list = await api(s, "/trade-portal-orders?status=COMPLETED");
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0].salesOrderId).toBe(so.body.order.salesOrderId);

    // pesanan TEMPO → PENDING_CONFIRM langsung, bisa dibatalkan
    const tempo = await api(s, `/trade-portal/${portal.body.slug}/orders`, {
      agentId: agent.body.id, date: "2026-06-04", paymentType: "TEMPO",
      items: [{ itemId: s.itemId, qty: 1 }],
    });
    expect(tempo.status, JSON.stringify(tempo.body)).toBe(201);
    expect(tempo.body.status).toBe("PENDING_CONFIRM");

    const cancelled = await api(s, `/trade-portal-orders/${tempo.body.id}/cancel`, { reason: "Batal beli" }, "POST");
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(201);
    expect(cancelled.body.status).toBe("CANCELLED");

    const cancelAgain = await api(s, `/trade-portal-orders/${tempo.body.id}/cancel`, {}, "POST");
    expect(cancelAgain.status).toBe(400);
  });

  it("Validasi Trade Portal: slug, item, tempo nonaktif, agen nonaktif", async () => {
    const s = await setup();
    const portal = await api(s, "/trade-portals", { shopName: "Portal Validasi" });
    expect(portal.status, JSON.stringify(portal.body)).toBe(201);
    const cat = await api(s, `/trade-portals/${portal.body.id}/catalogs`, { name: "Umum" });
    const prod = await api(s, `/trade-portals/${portal.body.id}/products`, {
      catalogId: cat.body.id, itemId: s.itemId,
    });
    expect(prod.status, JSON.stringify(prod.body)).toBe(201);
    const agent = await api(s, `/trade-portals/${portal.body.id}/agents`, { name: "Agen X" });

    // TEMPO nonaktif
    const tempo = await api(s, `/trade-portal/${portal.body.slug}/orders`, {
      agentId: agent.body.id, paymentType: "TEMPO", items: [{ itemId: s.itemId, qty: 1 }],
    });
    expect(tempo.status).toBe(400);
    expect(String(tempo.body.message)).toMatch(/Tempo payment not enabled/);

    // agen belum aktif & tanpa kode
    const notActive = await api(s, `/trade-portal/${portal.body.slug}/orders`, {
      agentId: agent.body.id, paymentType: "CASH", items: [{ itemId: s.itemId, qty: 1 }],
    });
    expect(notActive.status).toBe(400);
    expect(String(notActive.body.message)).toMatch(/Agent is not active/);

    // item tidak ada di portal
    const otherItem = await api(s, "/items", { code: "TP-2", name: "Item Lain", unit: "PCS" });
    const notInPortal = await api(s, `/trade-portal/${portal.body.slug}/orders`, {
      agentId: agent.body.id, inviteCode: agent.body.inviteCode, paymentType: "CASH",
      items: [{ itemId: otherItem.body.id, qty: 1 }],
    });
    expect(notInPortal.status).toBe(400);
    expect(String(notInPortal.body.message)).toMatch(/not available in trade portal/);

    // harga 0 dan selling price 0 → price not set
    const freeItem = await api(s, "/items", { code: "TP-3", name: "Item Gratis", unit: "PCS", sellingPrice: "0" });
    const freeProd = await api(s, `/trade-portals/${portal.body.id}/products`, {
      catalogId: cat.body.id, itemId: freeItem.body.id, price: "0",
    });
    expect(freeProd.status, JSON.stringify(freeProd.body)).toBe(201);
    const freeAdj = await api(s, "/item-adjustments", {
      itemId: freeItem.body.id, warehouseId: s.warehouseId, date: "2026-06-01", qty: "5", unitCost: "1000",
    });
    expect(freeAdj.status, JSON.stringify(freeAdj.body)).toBe(201);
    const noPrice = await api(s, `/trade-portal/${portal.body.slug}/orders`, {
      agentId: agent.body.id, inviteCode: agent.body.inviteCode, paymentType: "CASH",
      items: [{ itemId: freeItem.body.id, qty: 1 }],
    });
    expect(noPrice.status).toBe(400);
    expect(String(noPrice.body.message)).toMatch(/Price for item TP-3 is not set/);

    // hapus produk → nonaktif
    const removed = await api(s, `/trade-portals/${portal.body.id}/products/${prod.body.id}`, undefined, "DELETE");
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(removed.body.isActive).toBe(false);
  });
});
