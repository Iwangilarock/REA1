import { randomUUID } from "node:crypto";
import type { Queryable } from "../db.js";
import { audit, dec, fmt, LedgerError, nextNumber, postJournal } from "../ledger.js";

const CHANNELS = ["SHOPEE", "TOKOPEDIA", "TIKTOKSHOP", "LAZADA", "BLIBLI", "OTHER"];

function validDate(v: unknown, label: string): string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    throw new LedgerError(`${label} must be a valid date (YYYY-MM-DD)`, 400);
  }
  const [y, m, d] = v.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new LedgerError(`${label} must be a valid date (YYYY-MM-DD)`, 400);
  }
  return v;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

async function accountIdByCode(db: Queryable, companyId: string, code: string): Promise<string> {
  const r = await db.query<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND code = $2`,
    [companyId, code],
  );
  if (!r.rows.length) throw new LedgerError(`Account code not found: ${code}`, 404);
  return r.rows[0].id;
}

async function reverseJournal(
  db: Queryable,
  companyId: string,
  journalId: string,
  opts: { userId?: string | null; memo?: string; date?: string },
) {
  const lines = await db.query<{ account_id: string; debit: string; credit: string }>(
    `SELECT account_id, debit, credit FROM journal_lines WHERE journal_id = $1 AND company_id = $2`,
    [journalId, companyId],
  );
  if (!lines.rows.length) throw new LedgerError("Journal not found", 404);
  return postJournal(db, {
    companyId,
    date: opts.date ?? today(),
    memo: opts.memo ?? "Reversal",
    source: "JV",
    userId: opts.userId ?? null,
    lines: lines.rows.map((l) => ({ accountId: l.account_id, debit: l.credit, credit: l.debit })),
  });
}

export async function createMarketplacePayout(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  body: {
    date?: string;
    channel?: string;
    bankAccountId?: string;
    grossAmount?: string | number;
    feeAmount?: string | number;
    memo?: string;
  },
) {
  const channel = body?.channel;
  if (typeof channel !== "string" || !CHANNELS.includes(channel)) {
    throw new LedgerError("Invalid channel", 400);
  }
  const date = validDate(body.date, "date");
  if (!body.bankAccountId) throw new LedgerError("bankAccountId required", 400);
  const bank = await db.query<{ id: string; account_id: string }>(
    `SELECT id, account_id FROM bank_accounts WHERE id = $1 AND company_id = $2`,
    [body.bankAccountId, ctx.companyId],
  );
  if (!bank.rows.length) throw new LedgerError("Bank account not found", 404);
  if (body.grossAmount === undefined || body.grossAmount === null || body.grossAmount === "") {
    throw new LedgerError("grossAmount required", 400);
  }
  const gross = dec(body.grossAmount);
  if (gross <= 0n) throw new LedgerError("grossAmount must be greater than 0", 400);
  const fee = body.feeAmount === undefined || body.feeAmount === null || body.feeAmount === ""
    ? 0n
    : dec(body.feeAmount);
  if (fee < 0n) throw new LedgerError("feeAmount must be non-negative", 400);
  if (fee >= gross) throw new LedgerError("Fee must be less than gross amount", 400);
  const net = gross - fee;

  const feeAccount = await accountIdByCode(db, ctx.companyId, "5230");
  const arAccount = await accountIdByCode(db, ctx.companyId, "1200");
  const lines: { accountId: string; debit?: string; credit?: string }[] = [
    { accountId: bank.rows[0].account_id, debit: fmt(net) },
  ];
  if (fee > 0n) lines.push({ accountId: feeAccount, debit: fmt(fee) });
  lines.push({ accountId: arAccount, credit: fmt(gross) });

  const number = await nextNumber(db, ctx.companyId, "MPY", "marketplace_payouts", undefined, ctx.userId);
  const journal = await postJournal(db, {
    companyId: ctx.companyId,
    date,
    memo: body.memo || `Payout ${channel} ${number}`,
    source: number,
    userId: ctx.userId,
    lines,
  });
  const id = randomUUID();
  await db.query(
    `INSERT INTO marketplace_payouts
       (id, company_id, number, date, channel, bank_account_id, gross_amount, fee_amount, net_amount, journal_id, status, memo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'POSTED',$11)`,
    [id, ctx.companyId, number, date, channel, bank.rows[0].id, fmt(gross), fmt(fee), fmt(net), journal.id, body.memo ?? ""],
  );
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "POST",
    entity: "marketplace_payout",
    entityId: id,
    detail: { number, journal: journal.number },
  });
  return {
    id,
    number,
    date,
    channel,
    bank_account_id: bank.rows[0].id,
    gross_amount: fmt(gross),
    fee_amount: fmt(fee),
    net_amount: fmt(net),
    status: "POSTED",
    memo: body.memo ?? "",
    journal_id: journal.id,
    journalNumber: journal.number,
  };
}

export async function listMarketplacePayouts(db: Queryable, companyId: string) {
  const r = await db.query(
    `SELECT mp.id, mp.number, mp.date::text AS date, mp.channel, mp.bank_account_id,
            ba.name AS bank_name, mp.gross_amount, mp.fee_amount, mp.net_amount,
            mp.status, mp.memo, mp.journal_id, mp.created_at
       FROM marketplace_payouts mp JOIN bank_accounts ba ON ba.id = mp.bank_account_id
      WHERE mp.company_id = $1 ORDER BY mp.date DESC, mp.number DESC`,
    [companyId],
  );
  return { data: r.rows };
}

export async function voidMarketplacePayout(
  db: Queryable,
  ctx: { companyId: string; userId: string },
  id: string,
) {
  const r = await db.query<{ id: string; number: string; status: string; journal_id: string }>(
    `SELECT id, number, status, journal_id FROM marketplace_payouts WHERE id = $1 AND company_id = $2`,
    [id, ctx.companyId],
  );
  const mp = r.rows[0];
  if (!mp) throw new LedgerError("Marketplace payout not found", 404);
  if (mp.status !== "POSTED") throw new LedgerError("Marketplace payout is not POSTED", 400);
  const rev = await reverseJournal(db, ctx.companyId, mp.journal_id, {
    userId: ctx.userId,
    memo: `Reversal of marketplace payout ${mp.number}`,
  });
  await db.query(`UPDATE marketplace_payouts SET status = 'VOID' WHERE id = $1 AND company_id = $2`, [id, ctx.companyId]);
  await audit(db, {
    companyId: ctx.companyId,
    userId: ctx.userId,
    action: "VOID",
    entity: "marketplace_payout",
    entityId: id,
    detail: { number: mp.number, reversal: rev.number },
  });
  return { id, number: mp.number, status: "VOID", reversalNumber: rev.number };
}
