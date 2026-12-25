// F36: endpoint SmartLink E-Commerce (webhook order + sinkronisasi stok).
// language: TypeScript, file: src/ledger/smartlink.controller.ts
import { Body, Controller, Get, Post, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import { requireAddon } from "./addons.js";
import {
  ecommerceStock,
  listEcommerceStockSyncs,
  receiveEcommerceOrder,
  syncEcommerceStock,
} from "./smartlink.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  await requireAddon(db, ctx.companyId, "smartlink-ecommerce");
  await requireModulePermission(db, ctx, "inventory");
  return { db, ctx };
}

@Controller("api/v1/smartlink/ecommerce")
export class SmartlinkController {
  @Post("orders")
  async receiveOrder(
    @Req() req: Request,
    @Body()
    body: {
      channel?: string;
      externalId?: string;
      date?: string;
      customerName?: string;
      items?: { sku?: string; qty?: string | number; unitPrice?: string | number }[];
      createSalesOrder?: boolean;
      deductStock?: boolean;
      warehouseId?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return receiveEcommerceOrder(db, ctx, body);
  }

  @Get("stock")
  async stock(@Req() req: Request, @Query("onlyAvailable") onlyAvailable?: string) {
    const { db, ctx } = await ctxOf(req);
    return ecommerceStock(db, ctx.companyId, onlyAvailable === "true" || onlyAvailable === "1");
  }

  @Post("stock/sync")
  async syncStock(@Req() req: Request, @Body() body: { channel?: string; memo?: string }) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return syncEcommerceStock(db, ctx, body ?? {});
  }

  @Get("stock/syncs")
  async syncs(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    return listEcommerceStockSyncs(db, ctx.companyId);
  }
}
