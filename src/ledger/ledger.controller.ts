import { Body, Controller, Get, Post, Req } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import {
  audit,
  dec,
  fmt,
  LedgerError,
  NORMAL,
  postJournal,
  reverseJournal,
  type AccountType,
  type JournalLineInput,
} from "../ledger.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class LedgerController {
  @Post("journals")
  async createJournal(
    @Req() req: Request,
    @Body()
    body: {
      date: string;
      memo?: string;
      lines: { accountId?: string; code?: string; debit?: string; credit?: string }[];
      source?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    if (!body?.date || !Array.isArray(body.lines)) throw new LedgerError("date and lines required", 400);
    const lines: JournalLineInput[] = [];
    for (const l of body.lines) {
      let accountId = l.accountId;
      if (!accountId && l.code) {
        const found = await db.query<{ id: string }>(
          `SELECT id FROM accounts WHERE company_id = $1 AND code = $2`,
          [ctx.companyId, l.code],
        );
        if (!found.rows.length) throw new LedgerError(`Account code not found: ${l.code}`, 404);
        accountId = found.rows[0].id;
      }
      if (!accountId) throw new LedgerError("accountId or code required per line", 400);
      lines.push({
        accountId,
        debit: l.debit ?? "0",
        credit: l.credit ?? "0",
      });
    }
    const res = await postJournal(db, {
      companyId: ctx.companyId,
      date: body.date,
      memo: body.memo,
      source: body.source ?? "JV",
      userId: ctx.userId,
      lines,
    });
    await audit(db, {
      companyId: ctx.companyId,
      userId: ctx.userId,
      action: "POST",
      entity: "journal",
      entityId: res.id,
      detail: { number: res.number },
    });
    return res;
  }

  @Get("journals")
  async listJournals(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    const journals = await db.query(
      `SELECT id, number, date, memo, status, source, created_at
         FROM journals WHERE company_id = $1 ORDER BY date DESC, number DESC`,
      [ctx.companyId],
    );
    const lines = await db.query<{ journal_id: string; account_id: string; debit: string; credit: string }>(
      `SELECT journal_id, account_id, debit, credit FROM journal_lines WHERE company_id = $1`,
      [ctx.companyId],
    );
    const byJournal = new Map<string, { accountId: string; debit: string; credit: string }[]>();
    for (const l of lines.rows) {
      const arr = byJournal.get(l.journal_id) ?? [];
      arr.push({ accountId: l.account_id, debit: l.debit, credit: l.credit });
      byJournal.set(l.journal_id, arr);
    }
    return journals.rows.map((j: Record<string, unknown>) => ({
      ...j,
      lines: byJournal.get(j.id as string) ?? [],
    }));
  }

  @Post("journals/:id/reverse")
  async reverse(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    const id = (req.params as Record<string, string>).id;
    const res = await reverseJournal(db, ctx.companyId, id, { userId: ctx.userId });
    return res;
  }

  @Get("accounts")
  async listAccounts(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    const res = await db.query(
      `SELECT id, code, name, type, normal, parent_id FROM accounts WHERE company_id = $1 ORDER BY code`,
      [ctx.companyId],
    );
    return res.rows;
  }

  @Post("accounts")
  async createAccount(
    @Req() req: Request,
    @Body() body: { code: string; name: string; type: AccountType; parentId?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    if (!body?.code || !body?.name || !body?.type) throw new LedgerError("code, name, type required", 400);
    const normal = NORMAL[body.type];
    if (!normal) throw new LedgerError("Invalid account type", 400);
    const exists = await db.query(`SELECT 1 FROM accounts WHERE company_id = $1 AND code = $2`, [
      ctx.companyId,
      body.code,
    ]);
    if (exists.rows.length) throw new LedgerError("Account code exists", 409);
    const id = randomUUID();
    await db.query(
      `INSERT INTO accounts (id, company_id, code, name, type, normal, parent_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [id, ctx.companyId, body.code, body.name, body.type, normal, body.parentId ?? null],
    );
    await audit(db, {
      companyId: ctx.companyId,
      userId: ctx.userId,
      action: "CREATE",
      entity: "account",
      entityId: id,
      detail: { code: body.code },
    });
    return { id, code: body.code, name: body.name, type: body.type, normal };
  }

  @Get("reports/trial-balance")
  async trialBalance(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    const rows = await db.query<{ id: string; code: string; name: string; type: AccountType; normal: string }>(
      `SELECT id, code, name, type, normal FROM accounts WHERE company_id = $1 ORDER BY code`,
      [ctx.companyId],
    );
    const sums = await db.query<{ account_id: string; debit: string; credit: string }>(
      `SELECT jl.account_id,
              COALESCE(SUM(jl.debit),0) AS debit,
              COALESCE(SUM(jl.credit),0) AS credit
         FROM journal_lines jl
         JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
        WHERE jl.company_id = $1
        GROUP BY jl.account_id`,
      [ctx.companyId],
    );
    const sumMap = new Map(sums.rows.map((s) => [s.account_id, s]));
    let totalDebit = 0n;
    let totalCredit = 0n;
    const lines = rows.rows.map((a) => {
      const s = sumMap.get(a.id);
      const d = s ? dec(s.debit) : 0n;
      const c = s ? dec(s.credit) : 0n;
      const balance = d - c;
      totalDebit += balance > 0n ? balance : 0n;
      totalCredit += balance < 0n ? -balance : 0n;
      return {
        accountId: a.id,
        code: a.code,
        name: a.name,
        type: a.type,
        debit: fmt(d),
        credit: fmt(c),
        balance: fmt(balance),
      };
    });
    return {
      lines,
      totalDebit: fmt(totalDebit),
      totalCredit: fmt(totalCredit),
      balanced: totalDebit === totalCredit,
    };
  }

  @Get("reports/balance-sheet")
  async balanceSheet(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    const tb = await this.trialBalance(req);
    const pick = (t: AccountType) => tb.lines.filter((l) => l.type === t);
    const sumType = (t: AccountType) =>
      pick(t).reduce((acc, l) => acc + dec(l.balance), 0n);
    const assets = sumType("ASSET");
    const liabilities = -sumType("LIABILITY");
    const equity = -sumType("EQUITY");
    const netIncome = -sumType("REVENUE") - sumType("EXPENSE");
    return {
      assets: fmt(assets),
      liabilities: fmt(liabilities),
      equity: fmt(equity),
      retainedEarnings: fmt(netIncome),
      totalLiabilitiesEquity: fmt(liabilities + equity + netIncome),
      balanced: assets === liabilities + equity + netIncome,
      lines: {
        ASSET: pick("ASSET"),
        LIABILITY: pick("LIABILITY"),
        EQUITY: pick("EQUITY"),
      },
    };
  }

  @Get("reports/income-statement")
  async incomeStatement(@Req() req: Request) {
    const tb = await this.trialBalance(req);
    const revenue = tb.lines
      .filter((l) => l.type === "REVENUE")
      .reduce((acc, l) => acc - dec(l.balance), 0n);
    const expense = tb.lines
      .filter((l) => l.type === "EXPENSE")
      .reduce((acc, l) => acc + dec(l.balance), 0n);
    return {
      revenue: fmt(revenue),
      expense: fmt(expense),
      netIncome: fmt(revenue - expense),
      lines: {
        REVENUE: tb.lines.filter((l) => l.type === "REVENUE"),
        EXPENSE: tb.lines.filter((l) => l.type === "EXPENSE"),
      },
    };
  }
}
