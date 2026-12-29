import { Body, Controller, Get, Param, Patch, Post, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import { LedgerError } from "../ledger.js";
import { createApprovalRequest, needsApproval } from "./approval.service.js";
import {
  autoMatchBankStatements,
  createBankAccount,
  createPayment,
  createReceipt,
  createTransfer,
  importBankStatement,
  listBankAccounts,
  listBankStatements,
  listReconciliations,
  matchBankStatement,
  parseBankStatementCsv,
  unmatchBankStatement,
  listTransactions,
  reconcile,
  updateBankAccount,
  voidTransaction,
} from "./cash.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class CashController {
  @Get("bank-accounts")
  async listBankAccounts(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "cash");
    return listBankAccounts(db, ctx.companyId);
  }

  @Post("bank-accounts")
  async createBankAccount(
    @Req() req: Request,
    @Body() body: { name: string; accountId: string; kind: "CASH" | "BANK"; accountNumber?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "cash");
    requireWrite(ctx);
    return createBankAccount(db, ctx, body);
  }

  @Patch("bank-accounts/:id")
  async updateBankAccount(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { name?: string; accountNumber?: string | null; isActive?: boolean },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "cash");
    requireWrite(ctx);
    return updateBankAccount(db, ctx, id, body);
  }

  @Post("cash-receipts")
  async createReceipt(
    @Req() req: Request,
    @Body()
    body: {
      bankAccountId: string;
      date: string;
      amount: string;
      contraAccountId?: string;
      contraAccountCode?: string;
      memo?: string;
      ref?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "cash");
    requireWrite(ctx);
    if (!body?.bankAccountId || !body.date || body.amount === undefined) {
      throw new LedgerError("bankAccountId, date and amount required", 400);
    }
    if (await needsApproval(db, ctx, "cash_bank")) {
      return createApprovalRequest(db, ctx, { action: "receipt", ...body }, "cash_bank");
    }
    return createReceipt(db, ctx, body);
  }

  @Post("cash-payments")
  async createPayment(
    @Req() req: Request,
    @Body()
    body: {
      bankAccountId: string;
      date: string;
      amount: string;
      contraAccountId?: string;
      contraAccountCode?: string;
      memo?: string;
      ref?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "cash");
    requireWrite(ctx);
    if (!body?.bankAccountId || !body.date || body.amount === undefined) {
      throw new LedgerError("bankAccountId, date and amount required", 400);
    }
    if (await needsApproval(db, ctx, "cash_bank")) {
      return createApprovalRequest(db, ctx, { action: "payment", ...body }, "cash_bank");
    }
    return createPayment(db, ctx, body);
  }

  @Post("cash-transfers")
  async createTransfer(
    @Req() req: Request,
    @Body()
    body: { fromBankAccountId: string; toBankAccountId: string; date: string; amount: string; memo?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "cash");
    requireWrite(ctx);
    if (!body?.fromBankAccountId || !body.toBankAccountId || !body.date || body.amount === undefined) {
      throw new LedgerError("fromBankAccountId, toBankAccountId, date and amount required", 400);
    }
    if (await needsApproval(db, ctx, "cash_bank")) {
      return createApprovalRequest(db, ctx, { action: "transfer", ...body }, "cash_bank");
    }
    return createTransfer(db, ctx, body);
  }

  @Get("cash-transactions")
  async listTransactions(
    @Req() req: Request,
    @Query("bankAccountId") bankAccountId?: string,
    @Query("type") type?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("page") page?: string,
    @Query("limit") limit?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "cash");
    return listTransactions(db, ctx.companyId, { bankAccountId, type, from, to, page, limit });
  }

  @Post("cash-transactions/:id/void")
  async voidTransaction(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "cash");
    requireWrite(ctx);
    return voidTransaction(db, ctx, id);
  }

  @Post("bank-reconciliations")
  async reconcile(
    @Req() req: Request,
    @Body() body: { bankAccountId: string; statementDate: string; statementBalance: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "cash");
    requireWrite(ctx);
    return reconcile(db, ctx, body);
  }

  @Get("bank-reconciliations")
  async listReconciliations(@Req() req: Request, @Query("bankAccountId") bankAccountId?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "cash");
    return listReconciliations(db, ctx.companyId, bankAccountId);
  }

  @Post("bank-statements/import")
  async importBankStatement(
    @Req() req: Request,
    @Body() body: { bankAccountId?: string; csv?: string; rows?: import("./cash.service.js").BankStatementInput[]; autoMatch?: boolean },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "cash");
    requireWrite(ctx);
    return importBankStatement(db, ctx, body);
  }

  @Post("bank-statements/parse")
  async parseBankStatement(@Req() req: Request, @Body() body: { csv?: string }) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "cash");
    return { rows: parseBankStatementCsv(body?.csv ?? "") };
  }

  @Get("bank-statements")
  async listBankStatements(
    @Req() req: Request,
    @Query("bankAccountId") bankAccountId?: string,
    @Query("status") status?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "cash");
    return listBankStatements(db, ctx.companyId, { bankAccountId, status });
  }

  @Post("bank-statements/auto-match")
  async autoMatchBankStatements(@Req() req: Request, @Body() body: { bankAccountId?: string }) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "cash");
    requireWrite(ctx);
    return autoMatchBankStatements(db, ctx, body?.bankAccountId);
  }

  @Post("bank-statements/:id/match")
  async matchBankStatement(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { transactionId?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "cash");
    requireWrite(ctx);
    return matchBankStatement(db, ctx, id, body?.transactionId);
  }

  @Post("bank-statements/:id/unmatch")
  async unmatchBankStatement(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "cash");
    requireWrite(ctx);
    return unmatchBankStatement(db, ctx, id);
  }
}
