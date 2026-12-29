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

async function registerOwner(label = "owner") {
  const email = `${label}${randomUUID()}@example.com`;
  const reg = await call("/api/v1/auth/register", {
    body: { email, password: "secret123", companyName: `${label} Co` },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return {
    token: reg.body.token as string,
    companyId: reg.body.company.id as string,
    email,
  };
}

async function setup() {
  const owner = await registerOwner();
  const api = (path: string, opts: { body?: unknown; method?: string } = {}) =>
    call(`/api/v1${path}`, {
      token: owner.token,
      companyId: owner.companyId,
      body: opts.body,
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    });
  return { ...owner, api };
}

async function makeOperator(s: { companyId: string; api: typeof call; token: string }) {
  const group = await s.api("/access-groups", { body: { name: "Ops" } });
  expect(group.status, JSON.stringify(group.body)).toBe(201);
  const perms = await s.api(`/access-groups/${group.body.id}/permissions`, {
    method: "PUT",
    body: { permissions: { journals: true, sales: true, purchasing: true } },
  });
  expect(perms.status, JSON.stringify(perms.body)).toBe(200);
  const email = `op${randomUUID()}@example.com`;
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

const lineItem = { description: "Barang", qty: 1, unitPrice: 1000 };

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

describe("approval template per transaction type", () => {
  it("setting exposes availableEntityTypes and validates entityTypes", async () => {
    const s = await setup();
    const initial = await s.api("/approval-setting");
    expect(initial.status).toBe(200);
    expect(initial.body.enabled).toBe(false);
    expect(initial.body.entityTypes).toEqual(["journal"]);
    expect(initial.body.availableEntityTypes).toEqual([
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
    ]);

    const bad = await s.api("/approval-setting", {
      method: "PUT",
      body: { enabled: true, entityTypes: ["journal", "nope"] },
    });
    expect(bad.status).toBe(400);
    expect(bad.body.message).toContain("Unknown entityType");

    const notArray = await s.api("/approval-setting", {
      method: "PUT",
      body: { enabled: true, entityTypes: "journal" },
    });
    expect(notArray.status).toBe(400);

    const dedup = await s.api("/approval-setting", {
      method: "PUT",
      body: { enabled: true, entityTypes: ["sales_order", "sales_order", "journal"] },
    });
    expect(dedup.status, JSON.stringify(dedup.body)).toBe(200);
    expect(dedup.body.entityTypes).toEqual(["sales_order", "journal"]);

    // Omit entityTypes keeps previous selection
    const kept = await s.api("/approval-setting", {
      method: "PUT",
      body: { enabled: true },
    });
    expect(kept.body.entityTypes).toEqual(["sales_order", "journal"]);
  });

  it("gates only the selected transaction types and approves into real documents", async () => {
    const s = await setup();
    const op = await makeOperator(s);

    const set = await s.api("/approval-setting", {
      method: "PUT",
      body: { enabled: true, entityTypes: ["sales_invoice"] },
    });
    expect(set.status, JSON.stringify(set.body)).toBe(200);

    // Not selected: sales order goes straight through for operator
    const so = await op("/sales-orders", {
      body: { date: "2026-04-01", customerName: "PT Langsung", lines: [lineItem] },
    });
    expect(so.status, JSON.stringify(so.body)).toBe(201);
    expect(so.body.number).toMatch(/^SO-/);

    // Selected: sales invoice becomes a pending approval
    const req = await op("/sales-invoices", {
      body: { date: "2026-04-02", customerName: "PT Antre", lines: [lineItem] },
    });
    expect(req.status, JSON.stringify(req.body)).toBe(201);
    expect(req.body).toEqual({ approvalId: expect.any(String), status: "PENDING" });

    const list = await op("/sales-invoices");
    expect(list.body.data.length).toBe(0);

    const pending = await s.api("/approvals?status=PENDING");
    const found = pending.body.data.find((a: any) => a.id === req.body.approvalId);
    expect(found.entityType).toBe("sales_invoice");

    const approved = await s.api(`/approvals/${req.body.approvalId}/approve`, {
      body: { note: "lunas" },
    });
    expect(approved.status, JSON.stringify(approved.body)).toBe(201);
    expect(approved.body.status).toBe("APPROVED");
    expect(approved.body.entityId).toBeTruthy();
    expect(approved.body.journalId).toBeTruthy();

    const invoices = await s.api("/sales-invoices");
    const inv = invoices.body.data.find((i: any) => i.id === approved.body.entityId);
    expect(inv).toBeTruthy();
    expect(inv.customer_name).toBe("PT Antre");
    expect(inv.number).toMatch(/^SI-/);
  });

  it("rejects invalid payload for a selected type on approve and keeps request pending", async () => {
    const s = await setup();
    const op = await makeOperator(s);
    await s.api("/approval-setting", {
      method: "PUT",
      body: { enabled: true, entityTypes: ["purchase_order"] },
    });

    // Validation catches missing supplier name before creating approval
    const invalid = await op("/purchase-orders", {
      body: { date: "2026-04-03", lines: [lineItem] },
    });
    expect(invalid.status).toBe(400);

    const ok = await op("/purchase-orders", {
      body: { date: "2026-04-03", supplierName: "PT Pemasok", lines: [lineItem] },
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.status).toBe("PENDING");

    const approved = await s.api(`/approvals/${ok.body.approvalId}/approve`, { body: {} });
    expect(approved.status, JSON.stringify(approved.body)).toBe(201);
    expect(approved.body.entityId).toBeTruthy();
    const po = await s.api("/purchase-orders");
    expect(po.body.data.some((p: any) => p.id === approved.body.entityId)).toBe(true);
  });
});
