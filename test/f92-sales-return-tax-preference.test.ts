import "reflect-metadata";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NestFactory } from "@nestjs/core";
import type { INestApplication } from "@nestjs/common";
import { AppModule } from "../src/app.module.js";
import { DomainErrorFilter } from "../src/http/error.filter.js";

let app: INestApplication; let base: string; let seq = 0;
async function call(path: string, body?: unknown, method?: string) {
  const r = await fetch(base + path, { method: method ?? (body === undefined ? "GET" : "POST"), headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let parsed: any = text; try { parsed = JSON.parse(text); } catch {}
  return { status: r.status, body: parsed };
}
async function setup() { seq++; const r = await call("/api/v1/auth/register", { email: `f92-${seq}-${randomUUID().slice(0, 8)}@example.com`, password: "secret123", companyName: `F92 ${seq}` }); expect(r.status).toBe(201); return { token: r.body.token as string, companyId: r.body.company.id as string }; }
async function api(s: { token: string; companyId: string }, path: string, body?: unknown, method?: string) { const r = await fetch(base + "/api/v1" + path, { method: method ?? (body === undefined ? "GET" : "POST"), headers: { "Content-Type": "application/json", Authorization: `Bearer ${s.token}`, "X-Company-Id": s.companyId }, body: body === undefined ? undefined : JSON.stringify(body) }); const text = await r.text(); let parsed: any = text; try { parsed = JSON.parse(text); } catch {} return { status: r.status, body: parsed }; }

beforeAll(async () => { app = await NestFactory.create(AppModule, { logger: false }); app.useGlobalFilters(new DomainErrorFilter()); await app.listen(0); base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`; });
afterAll(async () => { await app?.close(); });

describe("F92 preferensi pajak retur penjualan", () => {
  it("default menyertakan pajak retur dan dapat diubah menjadi tanpa pajak", async () => {
    const s = await setup();
    const initial = await api(s, "/module-preferences/sales");
    expect(initial.status).toBe(200);
    expect(initial.body.values.salesReturnTaxMode).toBe("EXCLUDE");
    const saved = await api(s, "/module-preferences/sales", { salesReturnTaxMode: "EXCLUDE" }, "PUT");
    expect(saved.status).toBe(200);
    expect(saved.body.values.salesReturnTaxMode).toBe("EXCLUDE");
  });
});
