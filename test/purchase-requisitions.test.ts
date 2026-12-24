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

async function setup() {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `prq${randomUUID()}@example.com`, password: "secret123", companyName: "PRQ Co" },
  });
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

async function makeViewer(s: { token: string; companyId: string }): Promise<string> {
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

describe("F25.1 purchase requisitions", () => {
  it("create -> update -> confirm -> convert to PO", async () => {
    const s = await setup();
    const pr = await call("/api/v1/purchase-requisitions", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-02-01",
        requestor: "Gudang A",
        neededDate: "2026-02-05",
        memo: "Minta barang",
        lines: [
          { description: "Baut M8", qty: "10", unitPrice: "100" },
          { description: "Mur M8", qty: "5", unitPrice: "50" },
        ],
      },
    });
    expect(pr.status).toBe(201);
    expect(pr.body.number).toBe("PRQ-000001");
    expect(pr.body.status).toBe("DRAFT");
    expect(Number(pr.body.total)).toBe(1250);
    expect(pr.body.requestor).toBe("Gudang A");
    expect(pr.body.neededDate).toBe("2026-02-05");
    expect(pr.body.lines).toHaveLength(2);

    const list = await call("/api/v1/purchase-requisitions", { token: s.token, companyId: s.companyId });
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0].number).toBe("PRQ-000001");

    const upd = await call(`/api/v1/purchase-requisitions/${pr.body.id}`, {
      token: s.token,
      companyId: s.companyId,
      method: "PATCH",
      body: {
        requestor: "Gudang B",
        lines: [{ description: "Baut M10", qty: "4", unitPrice: "250" }],
      },
    });
    expect(upd.status).toBe(200);
    expect(upd.body.requestor).toBe("Gudang B");
    expect(Number(upd.body.total)).toBe(1000);
    expect(upd.body.lines).toHaveLength(1);

    const detail = await call(`/api/v1/purchase-requisitions/${pr.body.id}`, {
      token: s.token,
      companyId: s.companyId,
    });
    expect(detail.status).toBe(200);
    expect(detail.body.memo).toBe("Minta barang");

    const conf = await call(`/api/v1/purchase-requisitions/${pr.body.id}/confirm`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    expect(conf.status).toBe(201);
    expect(conf.body.status).toBe("CONFIRMED");

    const updConfirmed = await call(`/api/v1/purchase-requisitions/${pr.body.id}`, {
      token: s.token,
      companyId: s.companyId,
      method: "PATCH",
      body: { memo: "x" },
    });
    expect(updConfirmed.status).toBe(400);

    const conv = await call(`/api/v1/purchase-requisitions/${pr.body.id}/convert`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
      body: { date: "2026-02-02", supplierName: "Supplier A" },
    });
    expect(conv.status).toBe(201);
    expect(conv.body.status).toBe("PROCESSED");
    expect(conv.body.purchaseOrderNumber).toBe("PO-000001");
    expect(conv.body.purchaseOrderId).toBeTruthy();

    const po = await call(`/api/v1/purchase-orders/${conv.body.purchaseOrderId}`, {
      token: s.token,
      companyId: s.companyId,
    });
    expect(po.status).toBe(200);
    expect(po.body.number).toBe("PO-000001");
    expect(po.body.supplier_name ?? po.body.supplierName).toBe("Supplier A");
    expect(Number(po.body.total)).toBe(1000);
    expect(po.body.lines).toHaveLength(1);
    expect(po.body.lines[0].description).toBe("Baut M10");
    expect(Number(po.body.lines[0].qty)).toBe(4);

    const after = await call(`/api/v1/purchase-requisitions/${pr.body.id}`, { token: s.token, companyId: s.companyId });
    expect(after.body.status).toBe("PROCESSED");
    expect(after.body.poNumber).toBe("PO-000001");

    const convAgain = await call(`/api/v1/purchase-requisitions/${pr.body.id}/convert`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
      body: { supplierName: "Supplier A" },
    });
    expect(convAgain.status).toBe(400);
  });

  it("void, validation errors and viewer restriction", async () => {
    const s = await setup();
    const bad = await call("/api/v1/purchase-requisitions", {
      token: s.token,
      companyId: s.companyId,
      body: { date: "2026-02-01", lines: [{ description: "X", qty: "0", unitPrice: "10" }] },
    });
    expect(bad.status).toBe(400);

    const noLines = await call("/api/v1/purchase-requisitions", {
      token: s.token,
      companyId: s.companyId,
      body: { date: "2026-02-01", lines: [] },
    });
    expect(noLines.status).toBe(400);

    const badDate = await call("/api/v1/purchase-requisitions", {
      token: s.token,
      companyId: s.companyId,
      body: { date: "2026-13-99", lines: [{ description: "X", qty: "1", unitPrice: "10" }] },
    });
    expect(badDate.status).toBe(400);

    const pr = await call("/api/v1/purchase-requisitions", {
      token: s.token,
      companyId: s.companyId,
      body: { date: "2026-02-01", lines: [{ description: "X", qty: "1", unitPrice: "10" }] },
    });
    expect(pr.status).toBe(201);

    const notConfirmed = await call(`/api/v1/purchase-requisitions/${pr.body.id}/convert`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
      body: { supplierName: "Supplier A" },
    });
    expect(notConfirmed.status).toBe(400);

    const voided = await call(`/api/v1/purchase-requisitions/${pr.body.id}/void`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    expect(voided.status).toBe(201);
    expect(voided.body.status).toBe("VOID");

    const confirmVoid = await call(`/api/v1/purchase-requisitions/${pr.body.id}/confirm`, {
      token: s.token,
      companyId: s.companyId,
      method: "POST",
    });
    expect(confirmVoid.status).toBe(400);

    const missing = await call(`/api/v1/purchase-requisitions/${randomUUID()}`, {
      token: s.token,
      companyId: s.companyId,
    });
    expect(missing.status).toBe(404);

    const viewer = await makeViewer(s);
    const forbidden = await call("/api/v1/purchase-requisitions", {
      token: viewer,
      companyId: s.companyId,
      body: { date: "2026-02-01", lines: [{ description: "X", qty: "1", unitPrice: "10" }] },
    });
    expect(forbidden.status).toBe(403);
  });
});
