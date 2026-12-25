// F41: controller Checkin tenaga penjual & Trade Portal (Beta).
// language: TypeScript, file: src/ledger/checkin-trade.controller.ts
import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import { LedgerError } from "../ledger.js";
import { createCheckin, getCheckin, listCheckins } from "./checkin.service.js";
import {
  activateAgent,
  addPortalProduct,
  cancelPortalOrder,
  confirmPortalOrder,
  createCatalog,
  createPortal,
  createPortalOrder,
  createSalesOrderFromPortalOrder,
  getPortal,
  getPortalOrder,
  inviteAgent,
  listAgents,
  listCatalogs,
  listPortalOrders,
  listPortalProducts,
  listPortals,
  loginAgent,
  removePortalProduct,
  updatePortal,
  uploadPortalOrderPayment,
} from "./trade-portal.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class CheckinTradeController {
  // -------------------------------------------------- Checkin penjualan (menu Penjualan)

  @Get("sales-checkins")
  async listCheckins(
    @Req() req: Request,
    @Query("dateFrom") dateFrom?: string,
    @Query("dateTo") dateTo?: string,
    @Query("salesId") salesId?: string,
    @Query("customerId") customerId?: string,
    @Query("q") q?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return listCheckins(db, ctx.companyId, { dateFrom, dateTo, salesId, customerId, q });
  }

  @Get("sales-checkins/:id")
  async getCheckin(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return getCheckin(db, ctx.companyId, id);
  }

  @Post("sales-checkins")
  async createCheckin(
    @Req() req: Request,
    @Body() body: {
      salesId?: string; salesName?: string; customerId?: string; customerName?: string;
      address?: string; phone?: string; contactName?: string; branch?: string;
      checkedAt?: string; photoUrl?: string; note?: string;
      transactions?: { docType?: string; docId?: string; docNumber?: string; amount?: string | number }[];
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return createCheckin(db, ctx, body ?? {});
  }

  // -------------------------------------------------- Trade Portal (Beta)

  @Get("trade-portals")
  async listPortals(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return listPortals(db, ctx.companyId);
  }

  @Post("trade-portals")
  async createPortal(
    @Req() req: Request,
    @Body() body: {
      shopName?: string; slug?: string; description?: string; warehouseId?: string | null;
      paymentCash?: boolean; paymentTempo?: boolean; isActive?: boolean;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return createPortal(db, ctx, body ?? {});
  }

  @Get("trade-portals/:id")
  async getPortal(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return getPortal(db, ctx.companyId, id);
  }

  @Put("trade-portals/:id")
  async updatePortal(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: {
      shopName?: string; description?: string; warehouseId?: string | null;
      paymentCash?: boolean; paymentTempo?: boolean; isActive?: boolean;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return updatePortal(db, ctx, id, body ?? {});
  }

  @Get("trade-portals/:id/catalogs")
  async listCatalogs(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return listCatalogs(db, ctx.companyId, id);
  }

  @Post("trade-portals/:id/catalogs")
  async createCatalog(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { name?: string; description?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return createCatalog(db, ctx, id, body ?? {});
  }

  @Get("trade-portals/:id/products")
  async listPortalProducts(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return listPortalProducts(db, ctx.companyId, id);
  }

  @Post("trade-portals/:id/products")
  async addPortalProduct(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { catalogId?: string; itemId?: string; price?: string | number },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return addPortalProduct(db, ctx, id, body ?? {});
  }

  @Delete("trade-portals/:id/products/:productId")
  async removePortalProduct(
    @Req() req: Request,
    @Param("id") id: string,
    @Param("productId") productId: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return removePortalProduct(db, ctx, id, productId);
  }

  @Get("trade-portals/:id/agents")
  async listAgents(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return listAgents(db, ctx.companyId, id);
  }

  @Post("trade-portals/:id/agents")
  async inviteAgent(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { name?: string; email?: string; phone?: string; contactId?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return inviteAgent(db, ctx, id, body ?? {});
  }

  @Post("trade-portals/:id/agents/:agentId/activate")
  async activateAgent(@Req() req: Request, @Param("id") id: string, @Param("agentId") agentId: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return activateAgent(db, ctx, id, agentId);
  }

  @Get("trade-portal/:slug")
  async portalShop(@Req() req: Request, @Param("slug") slug: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    const list = await listPortals(db, ctx.companyId);
    const portal = list.data.find((p) => p.slug === slug);
    if (!portal) throw new LedgerError("Trade portal not found", 404);
    const [catalogs, products] = await Promise.all([
      listCatalogs(db, ctx.companyId, portal.id),
      listPortalProducts(db, ctx.companyId, portal.id),
    ]);
    return { portal, catalogs: catalogs.data, products: products.data };
  }

  @Post("trade-portal/:slug/login")
  async loginAgent(@Req() req: Request, @Param("slug") slug: string, @Body() body: { inviteCode?: string }) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return loginAgent(db, ctx.companyId, slug, body ?? {});
  }

  @Post("trade-portal/:slug/orders")
  async createPortalOrder(
    @Req() req: Request,
    @Param("slug") slug: string,
    @Body() body: {
      agentId?: string; inviteCode?: string; date?: string; paymentType?: string;
      note?: string; items?: { itemId?: string; qty?: string | number }[];
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return createPortalOrder(db, ctx, slug, body ?? {});
  }

  @Get("trade-portal-orders")
  async listPortalOrders(
    @Req() req: Request,
    @Query("status") status?: string,
    @Query("agentId") agentId?: string,
    @Query("portalId") portalId?: string,
    @Query("dateFrom") dateFrom?: string,
    @Query("dateTo") dateTo?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return listPortalOrders(db, ctx.companyId, { status, agentId, portalId, dateFrom, dateTo });
  }

  @Get("trade-portal-orders/:id")
  async getPortalOrder(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return getPortalOrder(db, ctx.companyId, id);
  }

  @Post("trade-portal-orders/:id/payment")
  async uploadPortalOrderPayment(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { paymentProof?: string; paymentNote?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return uploadPortalOrderPayment(db, ctx, id, body ?? {});
  }

  @Post("trade-portal-orders/:id/confirm")
  async confirmPortalOrder(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return confirmPortalOrder(db, ctx, id);
  }

  @Post("trade-portal-orders/:id/create-sales-order")
  async createSalesOrderFromPortalOrder(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return createSalesOrderFromPortalOrder(db, ctx, id);
  }

  @Post("trade-portal-orders/:id/cancel")
  async cancelPortalOrder(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { reason?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return cancelPortalOrder(db, ctx, id, body ?? {});
  }
}
