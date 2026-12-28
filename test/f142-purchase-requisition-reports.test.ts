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
  try { body = JSON.parse(text); } catch { /* csv or empty */ }
  return { status: res.status, body, headers: res.headers, text };
}

async function setup() {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f142-${randomUUID()}@example.com`, password: "secret123", companyName: "F142 Co" },
  });
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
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

describe("F142 laporan permintaan barang", () => {
  it("daftar, rincian, belum proses, CSV", async () => {
    const s = await setup();

    const draft = await call("/api/v1/purchase-requisitions", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-03-01",
        requestor: "Gudang A",
        neededDate: "2026-03-10",
        memo: "minta baut",
        lines: [
          { description: "Baut M8", qty: "10", unitPrice: "100" },
          { description: "Mur M8", qty: "5", unitPrice: "50" },
        ],
      },
    });
    expect(draft.status).toBe(201);

    const confirmed = await call("/api/v1/purchase-requisitions", {
      token: s.token,
      companyId: s.companyId,
      body: {
        date: "2026-03-02",
        requestor: "Gudang B",
        lines: [{ description: "Baut M8", qty: "10", unitPrice: "100" }],
      },
    });
    expect(confirmed.status).toBe(201);
    const conf = await call(`/api/v1/purchase-requisitions/${confirmed.body.id}/confirm`, {
      token: s.token,
      companyId: s.companyId,
      body: {},
    });
    expect(conf.status).toBe(201);
    expect(conf.body.status).toBe("CONFIRMED");

    const list = await call("/api/v1/reports/purchase-requisitions", { token: s.token, companyId: s.companyId });
    expect(list.status).toBe(200);
    expect(list.body.rows).toHaveLength(2);
    expect(list.body.rows[0].number).toBe("PRQ-000001");
    expect(list.body.rows[0].requestor).toBe("Gudang A");
    expect(list.body.rows[0].lineCount).toBe(2);
    expect(list.body.rows[1].status).toBe("CONFIRMED");
    expect(list.body.totals.requisitions).toBe(2);
    expect(list.body.totals.total).toBe("2250.0000");

    const byFrom = await call("/api/v1/reports/purchase-requisitions?from=2026-03-02&to=2026-03-02", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(byFrom.body.rows).toHaveLength(1);
    expect(byFrom.body.rows[0].number).toBe("PRQ-000002");

    const onlyConfirmed = await call("/api/v1/reports/purchase-requisitions?status=CONFIRMED", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(onlyConfirmed.body.rows).toHaveLength(1);
    expect(onlyConfirmed.body.rows[0].status).toBe("CONFIRMED");

    const badStatus = await call("/api/v1/reports/purchase-requisitions?status=NOPE", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(badStatus.status).toBe(400);

    const detail = await call("/api/v1/reports/purchase-requisitions-detail", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(detail.status).toBe(200);
    expect(detail.body.rows).toHaveLength(3);
    expect(detail.body.rows[0].itemName).toBe("Baut M8");
    expect(detail.body.totals.requisitions).toBe(2);
    expect(detail.body.totals.qty).toBe("25.0000");
    expect(detail.body.totals.amount).toBe("2250.0000");

    const unproc = await call("/api/v1/reports/purchase-requisition-unprocessed", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(unproc.status).toBe(200);
    const baut = unproc.body.rows.find((x: any) => x.description === "Baut M8");
    expect(baut.qty).toBe("20.0000");
    expect(baut.requisitions).toBe(2);
    expect(unproc.body.totals.qty).toBe("25.0000");

    const csv = await call("/api/v1/reports/export?report=purchase-requisitions", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(csv.status).toBe(200);
    expect(csv.text.split("\n")[0]).toContain("Nomor,Tanggal,Pemohon");
    expect(csv.text).toContain("PRQ-000001");

    const csvDetail = await call("/api/v1/reports/export?report=purchase-requisitions-detail", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(csvDetail.status).toBe(200);
    expect(csvDetail.text).toContain("Baut M8");

    const csvUnproc = await call("/api/v1/reports/export?report=purchase-requisition-unprocessed", {
      token: s.token,
      companyId: s.companyId,
    });
    expect(csvUnproc.status).toBe(200);
    expect(csvUnproc.text).toContain("Baut M8");
  });
});
