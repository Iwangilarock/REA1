import { Body, Controller, Get, Param, Patch, Post, Query, Req } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import {
  balanceSheet,
  incomeStatement,
  trialBalance,
  type DimensionFilters,
} from "./reports.service.js";
import { assertBranchAllowed, assertWithinBudget } from "./access.service.js";
import { createApprovalRequest, needsApproval } from "./approval.service.js";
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
      lines: {
        accountId?: string;
        code?: string;
        debit?: string;
        credit?: string;
        branchId?: string | null;
        departmentId?: string | null;
        projectId?: string | null;
      }[];
      source?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    await requireModulePermission(db, ctx, "journals");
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
        branchId: l.branchId ?? null,
        departmentId: l.departmentId ?? null,
        projectId: l.projectId ?? null,
      });
    }
    await assertBranchAllowed(db, ctx, lines.map((l) => l.branchId));
    await assertWithinBudget(db, ctx, body.date, lines);
    if (await needsApproval(db, ctx, "journal")) {
      return createApprovalRequest(
        db,
        ctx,
        {
          date: body.date,
          memo: body.memo,
          source: body.source ?? "JV",
          lines,
        },
        "journal",
      );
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
  async listJournals(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("accountId") accountId?: string,
    @Query("page") pageQ?: string,
    @Query("limit") limitQ?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "journals");
    const page = Math.max(1, Number(pageQ) || 1);
    const limit = Math.min(500, Math.max(1, Number(limitQ) || 50));
    const where: string[] = ["j.company_id = $1"];
    const params: unknown[] = [ctx.companyId];
    if (from) { params.push(from); where.push(`j.date >= $${params.length}`); }
    if (to) { params.push(to); where.push(`j.date <= $${params.length}`); }
    if (accountId) {
      params.push(accountId);
      where.push(`EXISTS (SELECT 1 FROM journal_lines jl WHERE jl.journal_id = j.id AND jl.account_id = $${params.length})`);
    }
    const cond = where.join(" AND ");
    const total = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM journals j WHERE ${cond}`,
      params,
    );
    const rows = await db.query(
      `SELECT j.id, j.number, j.date, j.memo, j.status, j.source, j.created_at
         FROM journals j WHERE ${cond}
        ORDER BY j.date DESC, j.number DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, (page - 1) * limit],
    );
    return {
      data: rows.rows,
      page,
      limit,
      total: total.rows[0]?.n ?? 0,
    };
  }

  @Get("journals/:id")
  async getJournal(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "journals");
    const j = await db.query(
      `SELECT id, number, date, memo, status, source, created_at
         FROM journals WHERE id = $1 AND company_id = $2`,
      [id, ctx.companyId],
    );
    const journal = j.rows[0];
    if (!journal) throw new LedgerError("Journal not found", 404);
    const lines = await db.query<{
      account_id: string; code: string; name: string; debit: string; credit: string;
      branch_id: string | null; department_id: string | null; project_id: string | null;
    }>(
      `SELECT jl.account_id, a.code, a.name, jl.debit, jl.credit,
              jl.branch_id, jl.department_id, jl.project_id
         FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
        WHERE jl.journal_id = $1 ORDER BY jl.id`,
      [id],
    );
    let totalDebit = 0n;
    let totalCredit = 0n;
    const outLines = lines.rows.map((l) => {
      totalDebit += dec(l.debit);
      totalCredit += dec(l.credit);
      return {
        accountId: l.account_id,
        code: l.code,
        name: l.name,
        debit: fmt(dec(l.debit)),
        credit: fmt(dec(l.credit)),
        branchId: l.branch_id,
        departmentId: l.department_id,
        projectId: l.project_id,
      };
    });
    return {
      ...journal,
      lines: outLines,
      totalDebit: fmt(totalDebit),
      totalCredit: fmt(totalCredit),
    };
  }

  @Post("journals/:id/reverse")
  async reverse(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    await requireModulePermission(db, ctx, "journals");
    const id = (req.params as Record<string, string>).id;
    const res = await reverseJournal(db, ctx.companyId, id, { userId: ctx.userId });
    return res;
  }

  @Get("accounts")
  async listAccounts(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "masters");
    const res = await db.query<{
      id: string; code: string; name: string; type: AccountType; normal: string;
      parent_id: string | null; is_active: boolean;
    }>(
      `SELECT id, code, name, type, normal, parent_id, is_active
         FROM accounts WHERE company_id = $1 ORDER BY code`,
      [ctx.companyId],
    );
    const groups: Record<string, unknown[]> = {
      ASSET: [], LIABILITY: [], EQUITY: [], REVENUE: [], EXPENSE: [],
    };
    for (const a of res.rows) {
      groups[a.type].push({ ...a, normalBalance: a.normal });
    }
    return { data: res.rows, groups };
  }

  @Patch("accounts/:id")
  async updateAccount(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { name?: string; parentId?: string | null; isActive?: boolean; type?: AccountType },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    await requireModulePermission(db, ctx, "masters");
    const cur = await db.query<{ code: string; name: string; type: AccountType; normal: string; parent_id: string | null; is_active: boolean }>(
      `SELECT code, name, type, normal, parent_id, is_active FROM accounts WHERE id = $1 AND company_id = $2`,
      [id, ctx.companyId],
    );
    const account = cur.rows[0];
    if (!account) throw new LedgerError("Account not found", 404);

    const hasJournal = await db.query(`SELECT 1 FROM journal_lines WHERE account_id = $1 LIMIT 1`, [id]);
    const used = hasJournal.rows.length > 0;

    if (body.type && body.type !== account.type) {
      if (used) throw new LedgerError("Cannot change type of account with journal entries", 400);
      if (!NORMAL[body.type]) throw new LedgerError("Invalid account type", 400);
    }
    if (body.isActive === false && used) {
      throw new LedgerError("Cannot deactivate account with journal entries", 400);
    }
    if (body.parentId) {
      if (body.parentId === id) throw new LedgerError("Account cannot be its own parent", 400);
      const p = await db.query(`SELECT 1 FROM accounts WHERE id = $1 AND company_id = $2`, [body.parentId, ctx.companyId]);
      if (!p.rows.length) throw new LedgerError("Parent account not found", 400);
    }

    const name = body.name ?? account.name;
    const type = body.type ?? account.type;
    const normal = NORMAL[type];
    const parentId = body.parentId === undefined ? account.parent_id : body.parentId;
    const isActive = body.isActive === undefined ? account.is_active : body.isActive;

    await db.query(
      `UPDATE accounts SET name = $1, type = $2, normal = $3, parent_id = $4, is_active = $5
        WHERE id = $6 AND company_id = $7`,
      [name, type, normal, parentId, isActive, id, ctx.companyId],
    );
    await audit(db, {
      companyId: ctx.companyId,
      userId: ctx.userId,
      action: "UPDATE",
      entity: "account",
      entityId: id,
      detail: { name, type, parentId, isActive },
    });
    return { id, code: account.code, name, type, normal, parentId, isActive };
  }

  @Post("accounts")
  async createAccount(
    @Req() req: Request,
    @Body() body: { code: string; name: string; type: AccountType; parentId?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    await requireModulePermission(db, ctx, "masters");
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

  @Get("reports/ledger")
  async ledgerReport(
    @Req() req: Request,
    @Query("accountId") accountId?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "reports");
    if (!accountId) throw new LedgerError("accountId required", 400);
    const acc = await db.query<{ id: string; code: string; name: string; type: AccountType; normal: string }>(
      `SELECT id, code, name, type, normal FROM accounts WHERE id = $1 AND company_id = $2`,
      [accountId, ctx.companyId],
    );
    const account = acc.rows[0];
    if (!account) throw new LedgerError("Account not found", 404);
    const dateFrom = from ?? "0001-01-01";
    const dateTo = to ?? "9999-12-31";

    const opening = await db.query<{ debit: string; credit: string }>(
      `SELECT COALESCE(SUM(jl.debit),0) AS debit, COALESCE(SUM(jl.credit),0) AS credit
         FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
        WHERE jl.company_id = $1 AND jl.account_id = $2 AND j.date < $3`,
      [ctx.companyId, accountId, dateFrom],
    );
    const openingBalance = dec(opening.rows[0].debit) - dec(opening.rows[0].credit);

    const rows = await db.query<{ id: string; date: string | Date; number: string; memo: string; debit: string; credit: string }>(
      `SELECT j.id, j.date, j.number, j.memo, jl.debit, jl.credit
         FROM journal_lines jl JOIN journals j ON j.id = jl.journal_id AND j.status = 'POSTED'
        WHERE jl.company_id = $1 AND jl.account_id = $2 AND j.date >= $3 AND j.date <= $4
        ORDER BY j.date, j.number, jl.id`,
      [ctx.companyId, accountId, dateFrom, dateTo],
    );

    let running = openingBalance;
    const lines = rows.rows.map((r) => {
      const d = dec(r.debit);
      const c = dec(r.credit);
      running += d - c;
      return {
        journalId: r.id,
        date: r.date instanceof Date ? r.date.toISOString().slice(0, 10) : String(r.date).slice(0, 10),
        number: r.number,
        memo: r.memo,
        debit: fmt(d),
        credit: fmt(c),
        balance: fmt(running),
      };
    });

    return {
      account: { id: account.id, code: account.code, name: account.name, type: account.type, normalBalance: account.normal },
      from: dateFrom,
      to: dateTo,
      openingBalance: fmt(openingBalance),
      lines,
      closingBalance: fmt(running),
    };
  }

  @Get("reports/trial-balance")
  async trialBalance(
    @Req() req: Request,
    @Query("asOf") asOf?: string,
    @Query("branchId") branchId?: string,
    @Query("departmentId") departmentId?: string,
    @Query("projectId") projectId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "reports");
    const filters: DimensionFilters = { branchId, departmentId, projectId };
    return trialBalance(db, ctx.companyId, asOf, filters);
  }

  @Get("reports/balance-sheet")
  async balanceSheet(
    @Req() req: Request,
    @Query("asOf") asOf?: string,
    @Query("branchId") branchId?: string,
    @Query("departmentId") departmentId?: string,
    @Query("projectId") projectId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "reports");
    const filters: DimensionFilters = { branchId, departmentId, projectId };
    return balanceSheet(db, ctx.companyId, asOf, filters);
  }

  @Get("reports/income-statement")
  async incomeStatement(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("branchId") branchId?: string,
    @Query("departmentId") departmentId?: string,
    @Query("projectId") projectId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "reports");
    const filters: DimensionFilters = { branchId, departmentId, projectId };
    return incomeStatement(db, ctx.companyId, from, to, filters);
  }

}
