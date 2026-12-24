import { Body, Controller, Delete, Get, Param, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import {
  createPeriodClosing,
  listPeriodClosings,
  reopenPeriodClosing,
} from "./period-closings.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class PeriodClosingsController {
  @Get("period-closings")
  async list(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    return listPeriodClosings(db, ctx.companyId);
  }

  @Post("period-closings")
  async create(@Req() req: Request, @Body() body: { period?: string; memo?: string }) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return createPeriodClosing(db, ctx, body ?? {});
  }

  @Delete("period-closings/:id")
  async reopen(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return reopenPeriodClosing(db, ctx, id);
  }
}
