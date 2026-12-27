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
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body };
}

interface Ctx { token: string; companyId: string; userId?: string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f86${randomUUID()}@example.com`, password: "secret123", companyName: "Akses Cetakan F86" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token as string, companyId: reg.body.company.id as string, userId: reg.body.user.id as string };
}

async function api(s: Ctx, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
}

async function html(s: Ctx, path: string) {
  const res = await fetch(`${base}/api/v1${path}`, {
    headers: { Authorization: `Bearer ${s.token}`, "X-Company-Id": s.companyId },
  });
  return { status: res.status, text: await res.text() };
}

async function makeInvoice(s: Ctx) {
  const inv = await api(s, "/sales-invoices", {
    date: "2026-12-05", customerName: "Pelanggan Format",
    lines: [
      { description: "Barang A", qty: "2", unitPrice: "1234567.89" },
      { description: "Barang B", qty: "1234.5", unitPrice: "10" },
    ],
  });
  expect(inv.status, JSON.stringify(inv.body)).toBe(201);
  return inv.body;
}

beforeAll(async () => {
  await getDb();
  app = await NestFactory.create(AppModule, { logger: false });
  app.useGlobalFilters(new DomainErrorFilter());
  await app.listen(0);
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});

afterAll(async () => {
  await app?.close();
});

async function makeViewer(s: Ctx) {
  const email = `viewer-${randomUUID().slice(0, 8)}@example.com`;
  const reg = await call("/api/v1/auth/register", {
    body: { email, password: "secret123", companyName: "Viewer Co" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  const invite = await api(s, `/companies/${s.companyId}/users`, {
    email, role: "VIEWER", groupId: null, branchIds: [],
  });
  expect(invite.status, JSON.stringify(invite.body)).toBe(201);
  const login = await call("/api/v1/auth/login", {
    body: { email, password: "secret123", companyId: s.companyId },
  });
  expect(login.status, JSON.stringify(login.body)).toBe(201);
  const viewer: Ctx = {
    token: login.body.token, companyId: s.companyId, userId: reg.body.user.id,
  };
  return viewer;
}

describe("F86 akses pengguna per desain cetakan", () => {
  it("validasi allowedUserIds dan pembatasan daftar + cetak", async () => {
    const owner = await setup();
    const viewer = await makeViewer(owner);
    const inv = await makeInvoice(owner);

    const badType = await api(owner, "/print-templates", {
      docType: "SALES_INVOICE", name: "Bad1", allowedUserIds: "x",
    });
    expect(badType.status).toBe(400);
    expect(badType.body.message).toBe("Invalid user id");

    const badUuid = await api(owner, "/print-templates", {
      docType: "SALES_INVOICE", name: "Bad2", allowedUserIds: ["bukan-uuid"],
    });
    expect(badUuid.status).toBe(400);
    expect(badUuid.body.message).toBe("Invalid user id");

    const unknown = await api(owner, "/print-templates", {
      docType: "SALES_INVOICE", name: "Bad3", allowedUserIds: [randomUUID()],
    });
    expect(unknown.status).toBe(400);
    expect(unknown.body.message).toBe("User not found");

    const publik = await api(owner, "/print-templates", {
      docType: "SALES_INVOICE", name: "Publik", headerText: "HEADER PUBLIK",
    });
    expect(publik.status, JSON.stringify(publik.body)).toBe(201);
    expect(publik.body.allowedUserIds).toEqual([]);

    const khusus = await api(owner, "/print-templates", {
      docType: "SALES_INVOICE", name: "Khusus Viewer", headerText: "HEADER VIEWER",
      allowedUserIds: [viewer.userId, viewer.userId],
    });
    expect(khusus.status, JSON.stringify(khusus.body)).toBe(201);
    expect(khusus.body.allowedUserIds).toEqual([viewer.userId]);

    const ownerOnly = await api(owner, "/print-templates", {
      docType: "SALES_INVOICE", name: "Owner Only", headerText: "HEADER OWNER", isDefault: true,
      allowedUserIds: [owner.userId],
    });
    expect(ownerOnly.status, JSON.stringify(ownerOnly.body)).toBe(201);

    const ownerList = await api(owner, "/print-templates?docType=SALES_INVOICE");
    expect(ownerList.status).toBe(200);
    expect(ownerList.body.data.map((t: any) => t.name)).toEqual(["Khusus Viewer", "Owner Only", "Publik"]);

    const viewerList = await api(viewer, "/print-templates?docType=SALES_INVOICE");
    expect(viewerList.status, JSON.stringify(viewerList.body)).toBe(200);
    expect(viewerList.body.data.map((t: any) => t.name)).toEqual(["Khusus Viewer", "Publik"]);

    const viewerDenied = await html(viewer, `/print/SALES_INVOICE/${inv.id}?templateId=${ownerOnly.body.id}`);
    expect(viewerDenied.status).toBe(403);
    expect(viewerDenied.text).toContain("No access to print template");

    const viewerAllowed = await html(viewer, `/print/SALES_INVOICE/${inv.id}?templateId=${khusus.body.id}`);
    expect(viewerAllowed.status).toBe(200);
    expect(viewerAllowed.text).toContain("HEADER VIEWER");

    const ownerAllowed = await html(owner, `/print/SALES_INVOICE/${inv.id}?templateId=${khusus.body.id}`);
    expect(ownerAllowed.status).toBe(200);
    expect(ownerAllowed.text).toContain("HEADER VIEWER");

    // default milik owner tidak dipakai viewer; fallback ke cetakan bawaan
    const viewerDefault = await html(viewer, `/print/SALES_INVOICE/${inv.id}`);
    expect(viewerDefault.status).toBe(200);
    expect(viewerDefault.text).not.toContain("HEADER OWNER");

    const ownerDefault = await html(owner, `/print/SALES_INVOICE/${inv.id}`);
    expect(ownerDefault.status).toBe(200);
    expect(ownerDefault.text).toContain("HEADER OWNER");

    // buka akses lewat PATCH
    const p = await api(owner, `/print-templates/${ownerOnly.body.id}`, { allowedUserIds: [] }, "PATCH");
    expect(p.status, JSON.stringify(p.body)).toBe(200);
    expect(p.body.allowedUserIds).toEqual([]);
    const viewerDefault2 = await html(viewer, `/print/SALES_INVOICE/${inv.id}`);
    expect(viewerDefault2.status).toBe(200);
    expect(viewerDefault2.text).toContain("HEADER OWNER");
  });
});
