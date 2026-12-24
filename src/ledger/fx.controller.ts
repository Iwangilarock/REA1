import { Body, Controller, Get, Param, Post, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import {
  createFxAccount,
  createFxRevaluation,
  createFxTransaction,
  getFxRevaluation,
  listCurrencies,
  listFxAccounts,
  listFxRevaluations,
  listFxTransactions,
  listRates,
  upsertRate,
  voidFxRevaluation,
  voidFxTransaction,
} from "./multicurrency.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class FxController {
  @Get("currencies")
  async listCurrencies(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fx");
    void ctx;
    return listCurrencies(db);
  }

  @Post("currencies/rates")
  async upsertRate(
    @Req() req: Request,
    @Body() body: { currencyCode: string; date: string; rate: string | number },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fx");
    requireWrite(ctx);
    return upsertRate(db, ctx, body);
  }

  @Get("currencies/rates")
  async listRates(@Req() req: Request, @Query("currencyCode") currencyCode?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fx");
    return listRates(db, ctx.companyId, currencyCode);
  }

  @Post("fx-accounts")
  async createFxAccount(@Req() req: Request, @Body() body: { bankAccountId: string; currencyCode: string }) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fx");
    requireWrite(ctx);
    return createFxAccount(db, ctx, body);
  }

  @Get("fx-accounts")
  async listFxAccounts(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fx");
    return listFxAccounts(db, ctx.companyId);
  }

  @Post("fx-transactions")
  async createFxTransaction(
    @Req() req: Request,
    @Body()
    body: {
      fxAccountId: string;
      date: string;
      type: "IN" | "OUT";
      qty: string | number;
      rate?: string | number;
      counterAccountId?: string;
      counterAccountCode?: string;
      memo?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fx");
    requireWrite(ctx);
    return createFxTransaction(db, ctx, body);
  }

  @Get("fx-transactions")
  async listFxTransactions(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fx");
    return listFxTransactions(db, ctx.companyId);
  }

  @Post("fx-transactions/:id/void")
  async voidFxTransaction(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fx");
    requireWrite(ctx);
    return voidFxTransaction(db, ctx, id);
  }

  @Post("fx-revaluations")
  async createFxRevaluation(@Req() req: Request, @Body() body: { date: string; memo?: string }) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fx");
    requireWrite(ctx);
    return createFxRevaluation(db, ctx, body);
  }

  @Get("fx-revaluations")
  async listFxRevaluations(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fx");
    return listFxRevaluations(db, ctx.companyId);
  }

  @Get("fx-revaluations/:id")
  async getFxRevaluation(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fx");
    return getFxRevaluation(db, ctx.companyId, id);
  }

  @Post("fx-revaluations/:id/void")
  async voidFxRevaluation(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "fx");
    requireWrite(ctx);
    return voidFxRevaluation(db, ctx, id);
  }
}
