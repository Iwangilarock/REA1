import { Body, Controller, Get, HttpCode, Post, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import { previewMonthEnd, processMonthEnd } from "./month-end.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class MonthEndController {
  @Get("month-end/preview")
  async preview(@Req() req: Request, @Query("period") period?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "month-end");
    return previewMonthEnd(db, ctx.companyId, period);
  }

  @Post("month-end/process")
  @HttpCode(200)
  async process(
    @Req() req: Request,
    @Body() body: { period?: string; steps?: string[]; memo?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "month-end");
    requireWrite(ctx);
    return processMonthEnd(db, ctx, body ?? {});
  }
}
