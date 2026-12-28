import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

describe("F104 format tanggal pada daftar transaksi dan dashboard", () => {
  it("memakai formatDate untuk tanggal dashboard, agenda, quotation, audit, dan ledger", () => {
    const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
    expect(html).toContain("${formatDate(j.date)}");
    expect(html).toContain("${formatDate(e.dueDate)}");
    expect(html).toContain("${formatDate(q.date)}");
    expect(html).toContain("${formatDate(a.createdAt)}");
    expect(html).toContain("${formatDate(l.date)}");
  });
});
