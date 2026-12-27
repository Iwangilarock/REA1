import { describe, expect, it } from "vitest";
import { createShippingMethod, listShippingMethods, updateShippingMethod } from "../src/ledger/shipping.service.js";

describe("F89 shipping methods", () => {
  it("creates, lists, and updates a company-scoped shipping method", async () => {
    const calls: string[] = [];
    const db = { query: async (sql: string) => {
      calls.push(sql);
      if (sql.startsWith("SELECT 1")) return { rows: [] };
      if (sql.startsWith("SELECT id, company_id, code")) return { rows: [{ id: "m1", company_id: "c1", code: "JNE", name: "JNE", description: "", is_active: true, created_at: "2026-12-28" }] };
      return { rows: [] };
    } } as any;
    const ctx = { companyId: "c1", userId: "u1" };
    const created = await createShippingMethod(db, ctx, { code: "jne", name: "JNE" });
    expect(created.code).toBe("JNE");
    expect((await listShippingMethods(db, "c1")).data[0].name).toBe("JNE");
    const updated = await updateShippingMethod(db, ctx, "m1", { name: "JNE Express", isActive: false });
    expect(updated.name).toBe("JNE Express");
    expect(updated.isActive).toBe(false);
    expect(calls.some((sql) => sql.includes("shipping_methods"))).toBe(true);
  });
});
