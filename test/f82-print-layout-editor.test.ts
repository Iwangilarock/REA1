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
  try { body = JSON.parse(text); } catch { /* non-json */ }
  return { status: res.status, body };
}

interface Ctx { token: string; companyId: string }

async function setup(): Promise<Ctx> {
  const reg = await call("/api/v1/auth/register", {
    body: { email: `f82${randomUUID()}@example.com`, password: "secret123", companyName: "Cetak F82" },
  });
  expect(reg.status, JSON.stringify(reg.body)).toBe(201);
  return { token: reg.body.token as string, companyId: reg.body.company.id as string };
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

function errMsg(body: any): string {
  return body?.message ?? body?.error?.message ?? "";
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

describe("F82 editor layout desain cetakan", () => {
  it("validates layout elements", async () => {
    const s = await setup();
    const cases: Array<[unknown, string]> = [
      ["nope", "Invalid layout: must be an array"],
      [[{ type: "FOO", text: "x" }], "Invalid layout: element 1 type"],
      [[{ type: "TEXT", text: "" }], "Invalid layout: element 1 text required"],
      [[{ type: "TEXT", text: "x", fontSize: 5 }], "Invalid layout: element 1 fontSize must be integer 6..80"],
      [[{ type: "TEXT", text: "x", placement: "SIDE" }], "Invalid layout: element 1 placement"],
      [[{ type: "TEXT", text: "x", width: 0 }], "Invalid layout: element 1 width must be 1..100"],
      [[{ type: "TEXT", text: "x", height: 5 }], "Invalid layout: element 1 height must be 10..400"],
      [[{ type: "TEXT", text: "x", align: "JUSTIFY" }], "Invalid layout: element 1 align"],
      [[{ type: "IMAGE", text: "javascript:alert(1)" }], "Invalid layout: element 1 image url must be http(s) or data:image"],
      [[{ type: "TABLE", columns: ["nope"] }], "Invalid layout: element 1 column nope"],
      [[{ type: "TABLE", columns: [] }], "Invalid layout: element 1 columns required"],
      [Array.from({ length: 31 }, () => ({ type: "TEXT", text: "x" })), "Invalid layout: max 30 elements"],
    ];
    for (const [layout, message] of cases) {
      const r = await api(s, "/print-templates", { docType: "SALES_INVOICE", name: `T ${randomUUID()}`, layout });
      expect(r.status, JSON.stringify(r.body)).toBe(400);
      expect(errMsg(r.body)).toBe(message);
    }

    const ok = await api(s, "/print-templates", {
      docType: "SALES_INVOICE", name: "Valid",
      layout: [{ type: "text", text: "Hello" }],
    });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.layout).toEqual([
      { type: "TEXT", text: "Hello", placement: "BODY", fontSize: 12, bold: false, align: "LEFT", border: false, width: 100, height: 80, columns: [] },
    ]);

    const noLayout = await api(s, "/print-templates", { docType: "SALES_INVOICE", name: "Tanpa Layout" });
    expect(noLayout.status).toBe(201);
    expect(noLayout.body.layout).toEqual([]);
  });

  it("stores layout on create/update and keeps it when layout omitted", async () => {
    const s = await setup();
    const t = await api(s, "/print-templates", {
      docType: "SALES_INVOICE", name: "Layout A",
      layout: [
        { type: "TEXT", text: "Halo", placement: "HEADER", fontSize: 16, bold: true, align: "CENTER", border: true, width: 80 },
        { type: "TABLE", columns: ["no", "description", "qty"] },
      ],
    });
    expect(t.status, JSON.stringify(t.body)).toBe(201);
    expect(t.body.layout.length).toBe(2);
    expect(t.body.layout[1].columns).toEqual(["no", "description", "qty"]);

    const upd = await api(s, `/print-templates/${t.body.id}`, { layout: [{ type: "QR", text: "{{doc_number}}", height: 120 }] }, "PATCH");
    expect(upd.status).toBe(200);
    expect(upd.body.layout).toEqual([
      { type: "QR", text: "{{doc_number}}", placement: "BODY", fontSize: 12, bold: false, align: "LEFT", border: false, width: 100, height: 120, columns: [] },
    ]);

    const keep = await api(s, `/print-templates/${t.body.id}`, { copyCount: 2 }, "PATCH");
    expect(keep.status).toBe(200);
    expect(keep.body.layout.length).toBe(1);
    expect(keep.body.layout[0].type).toBe("QR");

    const list = await api(s, "/print-templates?docType=SALES_INVOICE");
    const row = (list.body.data as any[]).find((x) => x.id === t.body.id);
    expect(row.layout.length).toBe(1);
  });

  it("renders TEXT, TABLE, QR, BARCODE and IMAGE in the requested placement", async () => {
    const s = await setup();
    await api(s, "/settings", { address: "Jl. Layout 8", phone: "021-888" }, "PUT");
    const inv = await api(s, "/sales-invoices", {
      date: "2026-12-05", customerName: "PT <Maju & Co>",
      lines: [
        { description: "Pump <A>", qty: "2", unitPrice: "1000000" },
        { description: "Motor B", qty: "1", unitPrice: "500000" },
      ],
    });
    expect(inv.status, JSON.stringify(inv.body)).toBe(201);
    const number = inv.body.number as string;

    const t = await api(s, "/print-templates", {
      docType: "SALES_INVOICE", name: "Layout Render", headerText: "Header biasa", footerText: "Footer biasa",
      layout: [
        { type: "TEXT", text: "Kepada {{company_name}} / {{doc_number}}", placement: "HEADER", bold: true },
        { type: "TEXT", text: "Total {{total}} - {{partner}} - {{tidak_ada}}", placement: "BODY", fontSize: 14, align: "RIGHT", border: true, width: 60 },
        { type: "TABLE", columns: ["description", "amount"], placement: "BODY" },
        { type: "QR", text: "{{doc_number}}", placement: "BODY", height: 100 },
        { type: "BARCODE", text: "{{doc_number}}", placement: "BODY", height: 60 },
        { type: "IMAGE", text: "https://example.com/logo.png", placement: "BODY", height: 40, align: "CENTER" },
        { type: "TEXT", text: "TTD: {{partner}}", placement: "FOOTER" },
      ],
    });
    expect(t.status, JSON.stringify(t.body)).toBe(201);

    const r = await html(s, `/print/SALES_INVOICE/${inv.body.id}?templateId=${t.body.id}`);
    expect(r.status).toBe(200);
    expect(r.text).toContain("Kepada Cetak F82 / " + number);
    expect(r.text).not.toContain("{{");
    expect(r.text).toContain("PT &lt;Maju &amp; Co&gt;");
    expect(r.text).toContain('data-el="TEXT"');
    expect(r.text).toContain("font-size:14px");
    expect(r.text).toContain("text-align:right");
    expect(r.text).toContain("border:1px solid #333");
    expect(r.text).toContain("width:60%");
    expect(r.text).toContain('data-el="TABLE"');
    expect(r.text).toContain('data-el="QR"');
    expect(r.text).toContain('data-el="BARCODE"');
    expect(r.text).toContain('data-el="IMAGE"');
    expect(r.text).toContain('<img src="https://example.com/logo.png"');
    expect((r.text.match(/<svg/g) ?? []).length).toBe(2);
    expect(r.text.indexOf("Kepada Cetak F82")).toBeLessThan(r.text.indexOf('class="meta"'));
    expect(r.text.indexOf('data-el="TABLE"')).toBeLessThan(r.text.indexOf('class="lines"'));
    expect(r.text.indexOf("TTD: PT &lt;Maju &amp; Co&gt;")).toBeGreaterThan(r.text.indexOf("Disetujui oleh"));
    expect(r.text.indexOf("TTD: PT &lt;Maju &amp; Co&gt;")).toBeLessThan(r.text.indexOf("Footer biasa"));

    const esc = await api(s, "/print-templates", {
      docType: "SALES_INVOICE", name: "Layout Escape",
      layout: [{ type: "TEXT", text: "<script>alert(1)</script>" }],
    });
    expect(esc.status).toBe(201);
    const r2 = await html(s, `/print/SALES_INVOICE/${inv.body.id}?templateId=${esc.body.id}`);
    expect(r2.status).toBe(200);
    expect(r2.text).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(r2.text).not.toContain("<script>alert(1)</script>");
  });
});
