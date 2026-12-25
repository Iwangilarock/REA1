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
  const res = await fetch(base + path, { method, headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

interface Ctx { token: string; companyId: string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `u${randomUUID()}@example.com`, password: "secret123", companyName: "Lot Co" },
  });
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

async function makeItem(s: Ctx, body: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const res = await api(s, "/items", {
    code: `BRG-${randomUUID().slice(0, 8)}`, name: "Barang Lot", unit: "PCS", sellingPrice: "10000", ...body,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

async function makeWarehouse(s: Ctx, name = "Gudang Utama"): Promise<Record<string, any>> {
  const res = await api(s, "/warehouses", { name });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body;
}

async function receive(
  s: Ctx,
  opts: {
    itemId: string; warehouseId: string; qty: string; unitPrice?: string; date?: string;
    batchNo?: string; expiryDate?: string; serials?: string[];
  },
) {
  const po = await api(s, "/purchase-orders", {
    date: opts.date ?? "2026-02-01",
    supplierName: "Supplier A",
    lines: [{ description: "Barang Lot", qty: opts.qty, unitPrice: opts.unitPrice ?? "1000", itemId: opts.itemId }],
  });
  expect(po.status, JSON.stringify(po.body)).toBe(201);
  await api(s, `/purchase-orders/${po.body.id}/confirm`, undefined, "POST");
  const detail = await api(s, `/purchase-orders/${po.body.id}`);
  const lineId = (detail.body.lines as { id: string }[])[0].id;
  const gr = await api(s, "/goods-receipts", {
    poId: po.body.id,
    date: opts.date ?? "2026-02-01",
    lines: [{
      poLineId: lineId,
      qty: opts.qty,
      warehouseId: opts.warehouseId,
      batchNo: opts.batchNo,
      expiryDate: opts.expiryDate,
      serials: opts.serials,
    }],
  });
  return { gr, poId: po.body.id as string, lineId };
}

async function deliver(
  s: Ctx,
  opts: {
    itemId: string; warehouseId: string; qty: string; date?: string;
    serials?: string[]; batchNo?: string;
  },
) {
  const so = await api(s, "/sales-orders", {
    date: opts.date ?? "2026-02-10",
    customerName: "Pelanggan A",
    lines: [{ description: "Barang Lot", qty: opts.qty, unitPrice: "15000", itemId: opts.itemId }],
  });
  expect(so.status, JSON.stringify(so.body)).toBe(201);
  await api(s, `/sales-orders/${so.body.id}/confirm`, undefined, "POST");
  const detail = await api(s, `/sales-orders/${so.body.id}`);
  const lineId = (detail.body.lines as { id: string }[])[0].id;
  return api(s, "/deliveries", {
    soId: so.body.id,
    date: opts.date ?? "2026-02-10",
    lines: [{
      soLineId: lineId,
      qty: opts.qty,
      warehouseId: opts.warehouseId,
      serials: opts.serials,
      batchNo: opts.batchNo,
    }],
  });
}

function makeStoreZip(files: Record<string, string>): Buffer {
  const names = Object.keys(files);
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const name of names) {
    const nameBuf = Buffer.from(name, "utf8");
    const data = Buffer.from(files[name], "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const centralSize = centrals.reduce((a, b) => a + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(names.length, 8);
  eocd.writeUInt16LE(names.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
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

describe("serial number tracking", () => {
  it("requires matching serial count, records lots, consumes and restores on void", async () => {
    const s = await setup();
    const wh = await makeWarehouse(s);
    const item = await makeItem(s, { trackSerial: true });
    expect(item.track_serial ?? item.trackSerial).toBe(true);

    const bad = await receive(s, { itemId: item.id, warehouseId: wh.id, qty: "2", serials: ["SN-1"] });
    expect(bad.gr.status).toBe(400);
    expect(bad.gr.body.message).toContain("requires 2 serial number(s)");

    const ok = await receive(s, {
      itemId: item.id, warehouseId: wh.id, qty: "2", unitPrice: "5000", serials: ["SN-1", "SN-2"],
    });
    expect(ok.gr.status, JSON.stringify(ok.gr.body)).toBe(201);

    const lots = await api(s, `/items/${item.id}/lots?warehouseId=${wh.id}`);
    expect(lots.status).toBe(200);
    expect(lots.body.data).toHaveLength(2);
    expect(lots.body.data.map((l: any) => l.serial_no).sort()).toEqual(["SN-1", "SN-2"]);
    expect(lots.body.data.every((l: any) => l.status === "AVAILABLE")).toBe(true);

    const dup = await receive(s, { itemId: item.id, warehouseId: wh.id, qty: "1", serials: ["SN-1"] });
    expect(dup.gr.status).toBe(400);
    expect(dup.gr.body.message).toContain("Serial already exists: SN-1");

    const wrongSerial = await deliver(s, {
      itemId: item.id, warehouseId: wh.id, qty: "1", serials: ["SN-9"],
    });
    expect(wrongSerial.status).toBe(400);
    expect(wrongSerial.body.message).toContain("Serial not available: SN-9");

    const do1 = await deliver(s, {
      itemId: item.id, warehouseId: wh.id, qty: "1", serials: ["SN-2"],
    });
    expect(do1.status, JSON.stringify(do1.body)).toBe(201);

    const lots2 = await api(s, `/items/${item.id}/lots?warehouseId=${wh.id}`);
    const sn2 = (lots2.body.data as any[]).find((l) => l.serial_no === "SN-2");
    const sn1 = (lots2.body.data as any[]).find((l) => l.serial_no === "SN-1");
    expect(sn2.status).toBe("ISSUED");
    expect(Number(sn2.qty)).toBe(0);
    expect(sn1.status).toBe("AVAILABLE");

    const voidGr = await api(s, `/goods-receipts/${ok.gr.body.id}/void`, undefined, "POST");
    expect(voidGr.status).toBe(400);
    expect(voidGr.body.message).toContain("serial/batch already issued");

    const voidDo = await api(s, `/deliveries/${do1.body.id}/void`, undefined, "POST");
    expect(voidDo.status, JSON.stringify(voidDo.body)).toBe(201);
    const lots3 = await api(s, `/items/${item.id}/lots?warehouseId=${wh.id}`);
    const sn2b = (lots3.body.data as any[]).find((l) => l.serial_no === "SN-2");
    expect(sn2b.status).toBe("AVAILABLE");
    expect(Number(sn2b.qty)).toBe(1);
  });

  it("item tracking flags can be updated via PATCH", async () => {
    const s = await setup();
    const item = await makeItem(s);
    expect(item.track_batch ?? item.trackBatch).toBe(false);
    const upd = await api(s, `/items/${item.id}`, { trackBatch: true }, "PATCH");
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body.track_batch ?? upd.body.trackBatch).toBe(true);
  });
});

describe("batch and expiry tracking", () => {
  it("requires batchNo, consumes FEFO, restores on void and reports expiring", async () => {
    const s = await setup();
    const wh = await makeWarehouse(s);
    const item = await makeItem(s, { trackBatch: true });

    const noBatch = await receive(s, { itemId: item.id, warehouseId: wh.id, qty: "5" });
    expect(noBatch.gr.status).toBe(400);
    expect(noBatch.gr.body.message).toContain("batchNo required");

    const late = await receive(s, {
      itemId: item.id, warehouseId: wh.id, qty: "5", batchNo: "B-LATE", expiryDate: "2028-01-01",
    });
    expect(late.gr.status, JSON.stringify(late.gr.body)).toBe(201);
    const early = await receive(s, {
      itemId: item.id, warehouseId: wh.id, qty: "5", batchNo: "B-EARLY", expiryDate: "2027-06-30",
    });
    expect(early.gr.status, JSON.stringify(early.gr.body)).toBe(201);

    const do1 = await deliver(s, {
      itemId: item.id, warehouseId: wh.id, qty: "7",
    });
    expect(do1.status, JSON.stringify(do1.body)).toBe(201);

    const lots = await api(s, `/items/${item.id}/lots?warehouseId=${wh.id}`);
    const earlyLot = (lots.body.data as any[]).find((l) => l.batch_no === "B-EARLY");
    const lateLot = (lots.body.data as any[]).find((l) => l.batch_no === "B-LATE");
    expect(earlyLot.status).toBe("ISSUED");
    expect(Number(earlyLot.qty)).toBe(0);
    expect(lateLot.status).toBe("AVAILABLE");
    expect(Number(lateLot.qty)).toBe(3);

    const exp = await api(s, "/reports/stock-expiring?before=2028-12-31");
    expect(exp.status).toBe(200);
    expect(exp.body.rows.some((r: any) => r.batch_no === "B-LATE")).toBe(true);

    const voidDo = await api(s, `/deliveries/${do1.body.id}/void`, undefined, "POST");
    expect(voidDo.status, JSON.stringify(voidDo.body)).toBe(201);
    const lots2 = await api(s, `/items/${item.id}/lots?warehouseId=${wh.id}`);
    const early2 = (lots2.body.data as any[]).find((l) => l.batch_no === "B-EARLY");
    expect(early2.status).toBe("AVAILABLE");
    expect(Number(early2.qty)).toBe(5);
  });

  it("batch-specific delivery only consumes that batch", async () => {
    const s = await setup();
    const wh = await makeWarehouse(s);
    const item = await makeItem(s, { trackBatch: true });
    await receive(s, { itemId: item.id, warehouseId: wh.id, qty: "4", batchNo: "B1", expiryDate: "2027-01-01" });
    await receive(s, { itemId: item.id, warehouseId: wh.id, qty: "4", batchNo: "B2", expiryDate: "2027-02-01" });
    const do1 = await deliver(s, { itemId: item.id, warehouseId: wh.id, qty: "3", batchNo: "B2" });
    expect(do1.status, JSON.stringify(do1.body)).toBe(201);
    const lots = await api(s, `/items/${item.id}/lots?warehouseId=${wh.id}`);
    const b1 = (lots.body.data as any[]).find((l) => l.batch_no === "B1");
    const b2 = (lots.body.data as any[]).find((l) => l.batch_no === "B2");
    expect(Number(b1.qty)).toBe(4);
    expect(Number(b2.qty)).toBe(1);
  });
});

describe("item transfer between warehouses with batches", () => {
  it("splits batch lot into destination warehouse and void reverses", async () => {
    const s = await setup();
    const whA = await makeWarehouse(s, "Gudang A");
    const whB = await makeWarehouse(s, "Gudang B");
    const item = await makeItem(s, { trackBatch: true });
    await receive(s, {
      itemId: item.id, warehouseId: whA.id, qty: "10", batchNo: "B1", expiryDate: "2027-05-01",
    });
    const trf = await api(s, "/item-transfers", {
      date: "2026-03-01", itemId: item.id, fromWarehouseId: whA.id, toWarehouseId: whB.id, qty: "4",
    });
    expect(trf.status, JSON.stringify(trf.body)).toBe(201);

    const lotsB = await api(s, `/items/${item.id}/lots?warehouseId=${whB.id}`);
    expect(lotsB.body.data).toHaveLength(1);
    expect(lotsB.body.data[0].batch_no).toBe("B1");
    expect(Number(lotsB.body.data[0].qty)).toBe(4);
    const lotsA = await api(s, `/items/${item.id}/lots?warehouseId=${whA.id}`);
    expect(Number(lotsA.body.data[0].qty)).toBe(6);

    const voidTrf = await api(s, `/item-transfers/${trf.body.id}/void`, undefined, "POST");
    expect(voidTrf.status, JSON.stringify(voidTrf.body)).toBe(201);
    const lotsA2 = await api(s, `/items/${item.id}/lots?warehouseId=${whA.id}`);
    const lotsB2 = await api(s, `/items/${item.id}/lots?warehouseId=${whB.id}`);
    expect(Number(lotsA2.body.data[0].qty)).toBe(10);
    expect(lotsB2.body.data[0].status).toBe("VOID");
  });
});

describe("stock opname import", () => {
  it("imports CSV rows matched by item code", async () => {
    const s = await setup();
    const wh = await makeWarehouse(s);
    const a = await makeItem(s, { code: "ITM-001" });
    const b = await makeItem(s, { code: "ITM-002" });
    const opn = await api(s, "/stock-opnames", { date: "2026-04-01", warehouseId: wh.id });
    expect(opn.status, JSON.stringify(opn.body)).toBe(201);

    const csv = "Kode,Qty\nITM-001,12\nITM-002,0\n";
    const imp = await api(s, `/stock-opnames/${opn.body.id}/import`, {
      contentBase64: Buffer.from(csv, "utf8").toString("base64"),
      filename: "opname.csv",
    });
    expect(imp.status, JSON.stringify(imp.body)).toBe(201);
    expect(imp.body.imported).toBe(2);
    const lineA = (imp.body.lines as any[]).find((l) => l.item_id === a.id || l.itemId === a.id);
    const lineB = (imp.body.lines as any[]).find((l) => l.item_id === b.id || l.itemId === b.id);
    expect(Number(lineA.counted_qty ?? lineA.countedQty)).toBe(12);
    expect(Number(lineB.counted_qty ?? lineB.countedQty)).toBe(0);
  });

  it("imports xlsx (zip) and reports unknown item code with row number", async () => {
    const s = await setup();
    const wh = await makeWarehouse(s);
    const a = await makeItem(s, { code: "XLS-001" });
    const opn = await api(s, "/stock-opnames", { date: "2026-04-01", warehouseId: wh.id });
    expect(opn.status, JSON.stringify(opn.body)).toBe(201);

    const shared = `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
      `<si><t>Kode</t></si><si><t>Qty</t></si><si><t>XLS-001</t></si></sst>`;
    const sheet = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>` +
      `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>` +
      `<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>7</v></c></row>` +
      `</sheetData></worksheet>`;
    const zip = makeStoreZip({
      "xl/worksheets/sheet1.xml": sheet,
      "xl/sharedStrings.xml": shared,
    });
    const imp = await api(s, `/stock-opnames/${opn.body.id}/import`, {
      contentBase64: zip.toString("base64"),
      filename: "opname.xlsx",
    });
    expect(imp.status, JSON.stringify(imp.body)).toBe(201);
    expect(imp.body.imported).toBe(1);
    const line = (imp.body.lines as any[]).find((l) => l.item_id === a.id || l.itemId === a.id);
    expect(Number(line.counted_qty ?? line.countedQty)).toBe(7);

    const opn2 = await api(s, "/stock-opnames", { date: "2026-04-01", warehouseId: wh.id });
    const bad = await api(s, `/stock-opnames/${opn2.body.id}/import`, {
      rows: [["Kode", "Qty"], ["NOPE-999", "3"]],
    });
    expect(bad.status).toBe(400);
    expect(bad.body.message).toContain("Row 2: item code not found: NOPE-999");
  });
});

describe("item lots listing filters", () => {
  it("filters item-lots by serial and status", async () => {
    const s = await setup();
    const wh = await makeWarehouse(s);
    const item = await makeItem(s, { trackSerial: true });
    await receive(s, { itemId: item.id, warehouseId: wh.id, qty: "2", serials: ["A-1", "A-2"] });
    const r = await api(s, `/item-lots?itemId=${item.id}&serialNo=A-2`);
    expect(r.status).toBe(200);
    expect(r.body.data).toHaveLength(1);
    expect(r.body.data[0].serial_no).toBe("A-2");
    expect(r.body.data[0].warehouse_name).toBe("Gudang Utama");
  });
});
