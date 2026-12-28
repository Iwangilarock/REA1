import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

describe("F103 format angka dan tanggal di UI mengikuti preferensi", () => {
  it("memuat helper format dari preferensi dan memakainya pada tabel UI", () => {
    const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
    expect(html).toContain("function formatNumber");
    expect(html).toContain("function formatDate");
    expect(html).toContain("state.settings.decimalFormat");
    expect(html).toContain("state.settings.dateFormat");
    expect(html).toContain("/settings");
    expect(html).toContain("formatNumber(");
    expect(html).toContain("formatDate(");
  });
});
