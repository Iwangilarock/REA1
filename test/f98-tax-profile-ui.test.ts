import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

describe("F98 indikator kelengkapan profil pajak di UI", () => {
  it("menyediakan indikator dan memuat endpoint kelengkapan profil", () => {
    const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
    expect(html).toContain('id="taxProfileCompleteness"');
    expect(html).toContain("/settings/tax-profile-completeness");
    expect(html).toContain("Muat Ulang Status Pajak");
  });
});
