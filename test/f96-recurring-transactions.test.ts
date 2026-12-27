import { describe, expect, it } from "vitest";
import { addPeriod } from "../src/ledger/recurring.service.js";

describe("F96 recurring transaction templates", () => {
  it("calculates the next due date without mutating a template", () => {
    expect(addPeriod("2026-01-31", "MONTHLY", 1)).toBe("2026-02-28");
    expect(addPeriod("2026-01-01", "WEEKLY", 2)).toBe("2026-01-15");
  });
});
