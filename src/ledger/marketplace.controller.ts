import { Body, Controller, Get, Param, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import {
  createMarketplacePayout,
  listMarketplacePayouts,
  voidMarketplacePayout,
} from "./marketplace.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class MarketplaceController {
  @Post("marketplace-payouts")
  async createMarketplacePayout(
    @Req() req: Request,
    @Body()
    body: {
      date: string;
      channel: string;
      bankAccountId: string;
      grossAmount: string | number;
      feeAmount?: string | number;
      memo?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return createMarketplacePayout(db, ctx, body);
  }

  @Get("marketplace-payouts")
  async listMarketplacePayouts(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return listMarketplacePayouts(db, ctx.companyId);
  }

  @Post("marketplace-payouts/:id/void")
  async voidMarketplacePayout(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return voidMarketplacePayout(db, ctx, id);
  }
}
