import { describe, expect, it } from "vitest";
import { assertWithinBudget } from "../src/ledger/access.service.js";

describe("F90 approval budget guard", () => {
  it("rejects an operator journal that would exceed its account budget", async () => {
    const db = { query: async (sql: string) => {
      if (sql.includes("FROM user_groups")) return { rows: [] };
      if (sql.includes("FROM budgets")) return { rows: [{ amount: "100.0000" }] };
      if (sql.includes("SUM(jl.debit")) return { rows: [{ amount: "90.0000" }] };
      if (sql.includes("FROM accounts")) return { rows: [{ code: "6100", name: "Beban" }] };
      return { rows: [] };
    } } as any;
    await expect(assertWithinBudget(db, { companyId: "c1", userId: "u1", role: "OPERATOR" } as any, "2026-12-28", [
      { accountId: "a1", debit: "20", credit: "0" },
    ])).rejects.toThrow("budget exceeded");
  });
});
