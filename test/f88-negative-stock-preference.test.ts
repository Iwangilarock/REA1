import { describe, expect, it } from "vitest";
import { assertStockAvailable } from "../src/ledger/inventory.service.js";

describe("F88 negative stock preference", () => {
  it("rejects outgoing quantity beyond stock when negative stock is disabled", async () => {
    const db = {
      query: async (sql: string) => {
        if (sql.includes("negative_stock_allowed")) return { rows: [{ negative_stock_allowed: false }] };
        return { rows: [{ qty: "3", value: "300000" }] };
      },
    } as any;

    await expect(
      assertStockAvailable(db, "company", "item", "warehouse", 40000n, "Barang A"),
    ).rejects.toThrow("Insufficient stock for item Barang A; available 3.0000, requested 4.0000");
  });

  it("allows outgoing quantity beyond stock when negative stock is enabled", async () => {
    const db = {
      query: async (sql: string) => {
        if (sql.includes("negative_stock_allowed")) return { rows: [{ negative_stock_allowed: true }] };
        return { rows: [{ qty: "3", value: "300000" }] };
      },
    } as any;

    await expect(
      assertStockAvailable(db, "company", "item", "warehouse", 40000n, "Barang A"),
    ).resolves.toBeUndefined();
  });
});
