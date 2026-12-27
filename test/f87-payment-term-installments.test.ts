import { describe, expect, it } from "vitest";
import { addDaysUtc, resolveDueDate } from "../src/ledger/terms.js";

describe("F87 payment term installments", () => {
  it("uses the last installment offset as the final due date", async () => {
    const db = { query: async () => ({ rows: [{ days: 30, final_days: 45 }] }) } as any;
    const result = await resolveDueDate(db, "company", "2026-12-01", "term", undefined);
    expect(result.dueDate).toBe("2027-01-15");
    expect(addDaysUtc("2026-12-01", 15)).toBe("2026-12-16");
  });
});
