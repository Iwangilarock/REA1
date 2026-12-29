// F165: jenis pajak tambahan pada master pajak (PPNBM, PPh 26, Bea Meterai)
import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";

let app: INestApplication;
let base = "";

async function call(path: string, opts: { token?: string; companyId?: string; body?: unknown; method?: string } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.companyId) headers["X-Company-Id"] = opts.companyId;
  const res = await fetch(base + path, {
    method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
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

let seq = 0;
async function setup() {
  seq += 1;
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f165-${seq}-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: `F165 ${seq}` },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
}

async function api(s: { token: string; companyId: string }, path: string, body?: unknown, method?: string) {
  return call(`/api/v1${path}`, { token: s.token, companyId: s.companyId, body, method });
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

describe("F165 jenis pajak PPNBM, PPh 26, Bea Meterai", () => {
  it("seed default memuat jenis baru, create/update, validasi 400, tipe tak dikenal ditolak", async () => {
    const s = await setup();

    const list = await api(s, "/taxes");
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    const data = list.body.data as { code: string; kind: string; account_code: string; rate: string }[];
    for (const k of ["PPNBM", "PPH26", "BEA_METERAI"]) {
      const found = data.find((t) => t.kind === k);
      expect(found, `seed ${k}`).toBeTruthy();
      expect(found!.account_code).toBe("2200");
    }
    expect(data.find((t) => t.kind === "PPH26")!.rate).toBe("20.0000");

    const ppnbm = await api(s, "/taxes", { code: "PPNBM-1", name: "PPNBM Barang Mewah", kind: "PPNBM", rate: 20 });
    expect(ppnbm.status, JSON.stringify(ppnbm.body)).toBe(201);
    expect(ppnbm.body.kind).toBe("PPNBM");
    expect(ppnbm.body.account_code).toBe("2200");

    const pph26 = await api(s, "/taxes", { code: "PPH26-1", name: "PPh 26", kind: "PPH26", rate: 20 });
    expect(pph26.status, JSON.stringify(pph26.body)).toBe(201);
    expect(pph26.body.kind).toBe("PPH26");

    const meterai = await api(s, "/taxes", { code: "BM-1", name: "Bea Meterai", kind: "BEA_METERAI", rate: 0 });
    expect(meterai.status, JSON.stringify(meterai.body)).toBe(201);
    expect(meterai.body.kind).toBe("BEA_METERAI");

    const upd = await api(s, `/taxes/${meterai.body.id}`, { name: "Bea Meterai 10000", rate: 0 }, "PUT");
    expect(upd.status, JSON.stringify(upd.body)).toBe(200);
    expect(upd.body.name).toBe("Bea Meterai 10000");

    const badKind = await api(s, "/taxes", { code: "X1", name: "X", kind: "PPNBM_EXTRA", rate: 1 });
    expect(badKind.status).toBe(400);
    expect(badKind.body.message).toBe("Invalid tax kind");

    const badRate = await api(s, "/taxes", { code: "X2", name: "X", kind: "BEA_METERAI", rate: 101 });
    expect(badRate.status).toBe(400);

    const dup = await api(s, "/taxes", { code: "PPNBM-1", name: "Dup", kind: "PPNBM", rate: 10 });
    expect(dup.status).toBe(400);
    expect(dup.body.message).toBe("Tax code already exists");

    const del = await api(s, `/taxes/${ppnbm.body.id}`, undefined, "DELETE");
    expect(del.status).toBe(200);
    expect(del.body.deleted).toBe(true);
  });
});
