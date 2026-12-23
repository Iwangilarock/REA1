import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { getDb, type Queryable } from "../src/db.js";
import {
  dec,
  fmt,
  LedgerError,
  NORMAL,
  postJournal,
  reverseJournal,
} from "../src/ledger.js";

let db: Queryable;
let companyId: string;
let cash: string;
let revenue: string;

async function newAccount(code: string, name: string, type: keyof typeof NORMAL): Promise<string> {
  const id = randomUUID();
  await db.query(
    `INSERT INTO accounts (id, company_id, code, name, type, normal) VALUES ($1,$2,$3,$4,$5,$6)`,
    [id, companyId, code, name, type, NORMAL[type]],
  );
  return id;
}

beforeAll(async () => {
  db = await getDb();
  companyId = randomUUID();
  await db.query(`INSERT INTO companies (id, name) VALUES ($1,$2)`, [companyId, "Test Co"]);
  cash = await newAccount("1100", "Kas", "ASSET");
  revenue = await newAccount("4100", "Pendapatan", "REVENUE");
});

describe("dec/fmt", () => {
  it("parses to scale 4", () => {
    expect(dec("1")).toBe(10000n);
    expect(dec("1.2345")).toBe(12345n);
    expect(dec("0.0001")).toBe(1n);
    expect(dec("-2.5")).toBe(-25000n);
    expect(fmt(12345n)).toBe("1.2345");
    expect(fmt(-25000n)).toBe("-2.5000");
  });
  it("rejects invalid", () => {
    expect(() => dec("abc")).toThrow(LedgerError);
    expect(() => dec("1.123456")).toThrow(LedgerError);
  });
});

describe("postJournal", () => {
  it("rejects unbalanced journal", async () => {
    await expect(
      postJournal(db, {
        companyId,
        date: "2026-01-01",
        lines: [
          { accountId: cash, debit: "100" },
          { accountId: revenue, credit: "99" },
        ],
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("posts a balanced journal and numbers it", async () => {
    const res = await postJournal(db, {
      companyId,
      date: "2026-01-02",
      memo: "Penjualan tunai",
      source: "JV",
      lines: [
        { accountId: cash, debit: "100.0000" },
        { accountId: revenue, credit: "100.0000" },
      ],
    });
    expect(res.number).toMatch(/^JV-\d{6}$/);
    const lines = await db.query(`SELECT count(*)::int AS n FROM journal_lines WHERE journal_id = $1`, [res.id]);
    expect((lines.rows[0] as { n: number }).n).toBe(2);
  });

  it("trial balance is balanced after postings", async () => {
    const sums = await db.query<{ d: string; c: string }>(
      `SELECT COALESCE(SUM(jl.debit),0) AS d, COALESCE(SUM(jl.credit),0) AS c
         FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id AND j.status='POSTED'
        WHERE jl.company_id = $1`,
      [companyId],
    );
    expect(dec(sums.rows[0].d)).toBe(dec(sums.rows[0].c));
  });
});

describe("reverseJournal", () => {
  it("reverses a journal and voids the original", async () => {
    const original = await postJournal(db, {
      companyId,
      date: "2026-01-03",
      source: "JV",
      lines: [
        { accountId: cash, debit: "50" },
        { accountId: revenue, credit: "50" },
      ],
    });
    const rev = await reverseJournal(db, companyId, original.id);
    expect(rev.number).not.toBe(original.number);

    const orig = await db.query<{ status: string }>(`SELECT status FROM journals WHERE id = $1`, [original.id]);
    expect(orig.rows[0].status).toBe("VOID");

    const revLines = await db.query<{ account_id: string; debit: string; credit: string }>(
      `SELECT account_id, debit, credit FROM journal_lines WHERE journal_id = $1`,
      [rev.id],
    );
    const cashLine = revLines.rows.find((r) => r.account_id === cash)!;
    expect(dec(cashLine.credit)).toBe(dec("50"));

    const bal = await db.query<{ d: string; c: string }>(
      `SELECT COALESCE(SUM(jl.debit),0) AS d, COALESCE(SUM(jl.credit),0) AS c
         FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id AND j.status='POSTED'
        WHERE jl.company_id = $1`,
      [companyId],
    );
    expect(dec(bal.rows[0].d)).toBe(dec(bal.rows[0].c));
  });
});
