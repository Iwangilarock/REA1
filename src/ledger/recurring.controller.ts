import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import {
  createRecurringTransaction,
  deleteRecurringTransaction,
  getRecurringTransaction,
  listRecurringTransactions,
  previewDueRecurringTransactions,
  runDueRecurringTransactions,
  runRecurringTransaction,
  updateRecurringTransaction,
} from "./recurring.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class RecurringController {
  @Get("recurring-transactions/preview")
  async preview(@Req() req: Request, @Query("asOf") asOf?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "recurring");
    return previewDueRecurringTransactions(db, ctx.companyId, asOf);
  }

  @Get("recurring-transactions")
  async list(@Req() req: Request, @Query("status") status?: string, @Query("due") due?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "recurring");
    return listRecurringTransactions(db, ctx.companyId, { status, due });
  }

  @Get("recurring-transactions/:id")
  async get(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "recurring");
    return getRecurringTransaction(db, ctx.companyId, id);
  }

  @Post("recurring-transactions")
  async create(
    @Req() req: Request,
    @Body()
    body: {
      name?: string;
      frequency?: string;
      interval?: number;
      startDate?: string;
      endDate?: string | null;
      memo?: string;
      lines?: unknown;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "recurring");
    requireWrite(ctx);
    return createRecurringTransaction(db, ctx, body ?? {});
  }

  @Post("recurring-transactions/run-due")
  @HttpCode(200)
  async runDue(@Req() req: Request, @Body() body: { asOf?: string }) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "recurring");
    requireWrite(ctx);
    return runDueRecurringTransactions(db, ctx, body ?? {});
  }

  @Post("recurring-transactions/:id/run")
  @HttpCode(200)
  async run(@Req() req: Request, @Param("id") id: string, @Body() body: { date?: string }) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "recurring");
    requireWrite(ctx);
    return runRecurringTransaction(db, ctx, id, body ?? {});
  }

  @Put("recurring-transactions/:id")
  async update(
    @Req() req: Request,
    @Param("id") id: string,
    @Body()
    body: {
      name?: string;
      frequency?: string;
      interval?: number;
      endDate?: string | null;
      memo?: string;
      lines?: unknown;
      isActive?: boolean;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "recurring");
    requireWrite(ctx);
    return updateRecurringTransaction(db, ctx, id, body ?? {});
  }

  @Delete("recurring-transactions/:id")
  async remove(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "recurring");
    requireWrite(ctx);
    return deleteRecurringTransaction(db, ctx, id);
  }
}
