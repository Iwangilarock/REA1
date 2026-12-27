import { describe, expect, it } from "vitest";
import { resolveShippingMethod } from "../src/ledger/shipping.service.js";

describe("F93 invoice shipping method", () => {
  it("resolves only active methods in the same company", async () => {
    const db = { query: async () => ({ rows: [{ id: "m1", code: "JNE", name: "JNE Express", is_active: true }] }) } as any;
    await expect(resolveShippingMethod(db, "c1", "m1")).resolves.toEqual({ id: "m1", code: "JNE", name: "JNE Express" });
  });

  it("rejects inactive methods", async () => {
    const db = { query: async () => ({ rows: [{ id: "m1", code: "JNE", name: "JNE Express", is_active: false }] }) } as any;
    await expect(resolveShippingMethod(db, "c1", "m1")).rejects.toThrow("Shipping method is inactive");
  });
});
