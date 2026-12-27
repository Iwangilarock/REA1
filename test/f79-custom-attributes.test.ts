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
  const method = opts.method ?? (opts.body !== undefined ? "POST" : "GET");
  const res = await fetch(base + path, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* non-json (html) */ }
  return { status: res.status, body };
}

interface Ctx { token: string; companyId: string; userId: string }
let seq = 0;

async function setup(): Promise<Ctx> {
  seq += 1;
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f79-${seq}-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: `F79 ${seq}` },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token, companyId: reg.body.company.id, userId: reg.body.user.id };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

async function createAttr(s: Ctx, body: Record<string, unknown>) {
  const r = await api(s, "/custom-attributes", body, "POST");
  return r;
}

beforeAll(async () => {
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  const addr = app.getHttpServer().address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  if (app) await app.close();
});

describe("F79 atribut tambahan rincian transaksi", () => {
  it("CRUD atribut dengan validasi tipe, opsi dropdown, nama unik dan batas jumlah", async () => {
    const s = await setup();
    const empty = await api(s, "/custom-attributes");
    expect(empty.status).toBe(200);
    expect(empty.body.data).toEqual([]);
    expect(empty.body.limits).toEqual({ TEXT: 15, NUMBER: 10, DATE: 2 });

    const text = await createAttr(s, { name: "Warna", fieldType: "TEXT" });
    expect(text.status, JSON.stringify(text.body)).toBe(201);
    expect(text.body).toMatchObject({ name: "Warna", fieldType: "TEXT", inputType: "TEXT", options: [], isActive: true });

    const dropdown = await createAttr(s, { name: "Bahan", fieldType: "TEXT", inputType: "DROPDOWN", options: ["Katun", "Polyester"] });
    expect(dropdown.status).toBe(201);
    expect(dropdown.body.options).toEqual(["Katun", "Polyester"]);

    const num = await createAttr(s, { name: "Berat", fieldType: "NUMBER" });
    expect(num.status).toBe(201);
    const date = await createAttr(s, { name: "Tanggal Kirim", fieldType: "DATE" });
    expect(date.status).toBe(201);

    const dup = await createAttr(s, { name: "Warna", fieldType: "TEXT" });
    expect(dup.status).toBe(400);
    expect(dup.body.message).toBe("Attribute name already exists");

    const badType = await createAttr(s, { name: "X", fieldType: "BOOLEAN" });
    expect(badType.status).toBe(400);
    expect(badType.body.message).toBe("Invalid field type");

    const noOptions = await createAttr(s, { name: "X", fieldType: "TEXT", inputType: "DROPDOWN" });
    expect(noOptions.status).toBe(400);
    expect(noOptions.body.message).toBe("Dropdown options required");

    const dropdownNum = await createAttr(s, { name: "X", fieldType: "NUMBER", inputType: "DROPDOWN", options: ["1"] });
    expect(dropdownNum.status).toBe(400);
    expect(dropdownNum.body.message).toBe("Dropdown input only allowed for TEXT field type");

    const upd = await api(s, `/custom-attributes/${text.body.id}`, { name: "Warna Produk" }, "PATCH");
    expect(upd.status).toBe(200);
    expect(upd.body.name).toBe("Warna Produk");

    const del = await api(s, `/custom-attributes/${dropdown.body.id}`, undefined, "DELETE");
    expect(del.status).toBe(200);
    const list = await api(s, "/custom-attributes");
    expect(list.body.data.map((a: any) => a.name)).toEqual(["Warna Produk", "Berat", "Tanggal Kirim"]);
  });

  it("menegakkan batas 15 TEXT, 10 NUMBER, 2 DATE per perusahaan", async () => {
    const s = await setup();
    for (let i = 0; i < 2; i++) {
      const r = await createAttr(s, { name: `Tanggal ${i}`, fieldType: "DATE" });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
    }
    const thirdDate = await createAttr(s, { name: "Tanggal 2", fieldType: "DATE" });
    expect(thirdDate.status).toBe(400);
    expect(thirdDate.body.message).toBe("Maximum 2 DATE custom attributes reached");

    for (let i = 0; i < 10; i++) {
      const r = await createAttr(s, { name: `Angka ${i}`, fieldType: "NUMBER" });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
    }
    const eleventhNum = await createAttr(s, { name: "Angka 10", fieldType: "NUMBER" });
    expect(eleventhNum.status).toBe(400);
    expect(eleventhNum.body.message).toBe("Maximum 10 NUMBER custom attributes reached");

    for (let i = 0; i < 15; i++) {
      const r = await createAttr(s, { name: `Teks ${i}`, fieldType: "TEXT" });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
    }
    const sixteenthText = await createAttr(s, { name: "Teks 15", fieldType: "TEXT" });
    expect(sixteenthText.status).toBe(400);
    expect(sixteenthText.body.message).toBe("Maximum 15 TEXT custom attributes reached");

    const first = (await api(s, "/custom-attributes")).body.data.find((a: any) => a.name === "Teks 0");
    const changeType = await api(s, `/custom-attributes/${first.id}`, { fieldType: "DATE" }, "PATCH");
    expect(changeType.status).toBe(400);
    expect(changeType.body.message).toBe("Maximum 2 DATE custom attributes reached");
  });

  it("mengatur rancangan formulir per jenis dokumen (atribut di luar rancangan tidak tampil)", async () => {
    const s = await setup();
    const a = (await createAttr(s, { name: "Warna", fieldType: "TEXT" })).body;
    const b = (await createAttr(s, { name: "Berat", fieldType: "NUMBER" })).body;
    const c = (await createAttr(s, { name: "Tanggal", fieldType: "DATE" })).body;

    const initial = await api(s, "/form-layouts/SALES_INVOICE");
    expect(initial.status).toBe(200);
    expect(initial.body.docType).toBe("SALES_INVOICE");
    expect(initial.body.attributes.every((x: any) => x.visible === false)).toBe(true);

    const saved = await api(s, "/form-layouts/SALES_INVOICE", { attributeIds: [a.id, c.id, c.id] }, "PUT");
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body.attributes.filter((x: any) => x.visible).map((x: any) => x.name)).toEqual(["Warna", "Tanggal"]);
    expect(saved.body.attributes.find((x: any) => x.id === b.id).visible).toBe(false);

    const purchase = await api(s, "/form-layouts/PURCHASE_INVOICE");
    expect(purchase.body.attributes.every((x: any) => x.visible === false)).toBe(true);

    const badDoc = await api(s, "/form-layouts/RECEIPT", { attributeIds: [] }, "PUT");
    expect(badDoc.status).toBe(400);
    expect(badDoc.body.message).toBe("Invalid doc type");

    const unknownAttr = await api(s, "/form-layouts/SALES_INVOICE", { attributeIds: [randomUUID()] }, "PUT");
    expect(unknownAttr.status).toBe(404);
    expect(unknownAttr.body.message).toBe("Attribute not found");
  });

  it("menyimpan nilai atribut per baris faktur penjualan, memvalidasi, dan menampilkan di cetakan", async () => {
    const s = await setup();
    const warna = (await createAttr(s, { name: "Warna", fieldType: "TEXT", inputType: "DROPDOWN", options: ["Merah", "Biru"] })).body;
    const berat = (await createAttr(s, { name: "Berat", fieldType: "NUMBER" })).body;
    const tanggal = (await createAttr(s, { name: "Tanggal Kirim", fieldType: "DATE" })).body;

    const inv = await api(s, "/sales-invoices", {
      date: "2026-12-20",
      customerName: "PT Pelanggan Atribut",
      lines: [
        { description: "Kain A", qty: 1, unitPrice: 100000, attributes: {
          [warna.id]: "Merah", [berat.id]: "2.5", [tanggal.id]: "2026-12-25",
        } },
        { description: "Kain B", qty: 2, unitPrice: 50000, attributes: {
          [warna.id]: "Biru",
        } },
      ],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);

    const got = await api(s, `/sales-invoices/${inv.body.id}`);
    expect(got.status).toBe(200);
    const lineA = got.body.lines.find((l: any) => l.description === "Kain A");
    const lineB = got.body.lines.find((l: any) => l.description === "Kain B");
    expect(lineA.attributes).toEqual([
      { id: warna.id, name: "Warna", fieldType: "TEXT", inputType: "DROPDOWN", value: "Merah" },
      { id: berat.id, name: "Berat", fieldType: "NUMBER", inputType: "TEXT", value: "2.5" },
      { id: tanggal.id, name: "Tanggal Kirim", fieldType: "DATE", inputType: "TEXT", value: "2026-12-25" },
    ]);
    expect(lineB.attributes).toEqual([
      { id: warna.id, name: "Warna", fieldType: "TEXT", inputType: "DROPDOWN", value: "Biru" },
    ]);

    const badDropdown = await api(s, "/sales-invoices", {
      date: "2026-12-20", customerName: "PT Pelanggan Atribut",
      lines: [{ description: "X", qty: 1, unitPrice: 1000, attributes: { [warna.id]: "Hijau" } }],
    });
    expect(badDropdown.status).toBe(400);
    expect(badDropdown.body.message).toBe("Invalid value for attribute Warna");

    const badNumber = await api(s, "/sales-invoices", {
      date: "2026-12-20", customerName: "PT Pelanggan Atribut",
      lines: [{ description: "X", qty: 1, unitPrice: 1000, attributes: { [berat.id]: "abc" } }],
    });
    expect(badNumber.status).toBe(400);
    expect(badNumber.body.message).toBe("Invalid value for attribute Berat");

    const badDate = await api(s, "/sales-invoices", {
      date: "2026-12-20", customerName: "PT Pelanggan Atribut",
      lines: [{ description: "X", qty: 1, unitPrice: 1000, attributes: { [tanggal.id]: "25-12-2026" } }],
    });
    expect(badDate.status).toBe(400);
    expect(badDate.body.message).toBe("Invalid value for attribute Tanggal Kirim");

    const badAttr = await api(s, "/sales-invoices", {
      date: "2026-12-20", customerName: "PT Pelanggan Atribut",
      lines: [{ description: "X", qty: 1, unitPrice: 1000, attributes: { [randomUUID()]: "x" } }],
    });
    expect(badAttr.status).toBe(404);
    expect(badAttr.body.message).toBe("Attribute not found");

    await api(s, `/custom-attributes/${warna.id}`, { isActive: false }, "PATCH");
    const inactive = await api(s, "/sales-invoices", {
      date: "2026-12-20", customerName: "PT Pelanggan Atribut",
      lines: [{ description: "X", qty: 1, unitPrice: 1000, attributes: { [warna.id]: "Merah" } }],
    });
    expect(inactive.status).toBe(400);
    expect(inactive.body.message).toBe("Attribute Warna is inactive");

    const printed = await api(s, `/print/SALES_INVOICE/${inv.body.id}`);
    expect(printed.status).toBe(200);
    expect(String(printed.body)).toContain("Warna: Merah");
    expect(String(printed.body)).toContain("Berat: 2.5");
    expect(String(printed.body)).toContain("Tanggal Kirim: 2026-12-25");
    expect(String(printed.body)).toContain("Warna: Biru");
  });

  it("menyimpan nilai atribut per baris faktur pembelian", async () => {
    const s = await setup();
    const catatan = (await createAttr(s, { name: "Catatan Gudang", fieldType: "TEXT" })).body;

    const pi = await api(s, "/purchase-invoices", {
      date: "2026-12-20",
      supplierName: "PT Supplier Atribut",
      lines: [{ description: "Bahan Baku", qty: 3, unitPrice: 20000, attributes: { [catatan.id]: "Rak 2" } }],
    });
    expect(pi.status, JSON.stringify(pi.body)).toBe(201);

    const got = await api(s, `/purchase-invoices/${pi.body.id}`);
    expect(got.status).toBe(200);
    expect(got.body.lines[0].attributes).toEqual([
      { id: catatan.id, name: "Catatan Gudang", fieldType: "TEXT", inputType: "TEXT", value: "Rak 2" },
    ]);

    const printed = await api(s, `/print/PURCHASE_INVOICE/${pi.body.id}`);
    expect(printed.status).toBe(200);
    expect(String(printed.body)).toContain("Catatan Gudang: Rak 2");
  });

  it("menolak penulisan atribut untuk peran VIEWER", async () => {
    const s = await setup();
    const email = `f79-viewer-${randomUUID().slice(0, 8)}@example.com`;
    const reg = await call("/api/v1/auth/register", {
      body: { email, password: "secret123", companyName: "Viewer Co" },
    });
    expect(reg.status).toBe(201);
    const invite = await api(s, `/companies/${s.companyId}/users`, {
      email, role: "VIEWER", branchIds: [],
    });
    expect(invite.status, JSON.stringify(invite.body)).toBe(201);
    const login = await call("/api/v1/auth/login", {
      body: { email, password: "secret123", companyId: s.companyId },
    });
    expect(login.status, JSON.stringify(login.body)).toBe(201);
    const vs: Ctx = { token: login.body.token, companyId: s.companyId, userId: reg.body.user.id };
    const list = await api(vs, "/custom-attributes");
    expect(list.status).toBe(200);
    const create = await api(vs, "/custom-attributes", { name: "X", fieldType: "TEXT" }, "POST");
    expect(create.status).toBe(403);
  });
});
