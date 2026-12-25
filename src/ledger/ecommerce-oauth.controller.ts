// F42: controller SmartLink E-Commerce OAuth connectors (Shopee, Tokopedia, Lazada).
// language: TypeScript, file: src/ledger/ecommerce-oauth.controller.ts
import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import { requireAddon } from "./addons.js";
import {
  createAuthorizeUrl,
  createConnector,
  deleteConnector,
  disconnectConnector,
  getConnector,
  listConnectors,
  oauthCallback,
  patchConnector,
  refreshConnector,
} from "./ecommerce-oauth.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  await requireAddon(db, ctx.companyId, "smartlink-ecommerce");
  await requireModulePermission(db, ctx, "settings");
  return { db, ctx };
}

@Controller("api/v1/smartlink/ecommerce")
export class EcommerceOauthController {
  @Get("connectors")
  async list(@Req() req: Request, @Query("channel") channel?: string) {
    const { db, ctx } = await ctxOf(req);
    return listConnectors(db, ctx.companyId, channel);
  }

  @Post("connectors")
  async create(
    @Req() req: Request,
    @Body()
    body: {
      channel?: string;
      shopName?: string;
      shopId?: string;
      clientId?: string;
      clientSecret?: string;
      redirectUri?: string;
      apiBase?: string;
      enabled?: boolean;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return createConnector(db, ctx, body ?? {});
  }

  @Get("connectors/:id")
  async get(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    return getConnector(db, ctx.companyId, id);
  }

  @Patch("connectors/:id")
  async patch(
    @Req() req: Request,
    @Param("id") id: string,
    @Body()
    body: {
      shopName?: string;
      shopId?: string;
      clientId?: string;
      clientSecret?: string;
      redirectUri?: string;
      apiBase?: string;
      enabled?: boolean;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return patchConnector(db, ctx, id, body ?? {});
  }

  @Delete("connectors/:id")
  async remove(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return deleteConnector(db, ctx, id);
  }

  @Post("connectors/:id/authorize-url")
  async authorizeUrl(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return createAuthorizeUrl(db, ctx, id);
  }

  @Post("connectors/:id/refresh")
  async refresh(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return refreshConnector(db, ctx, id);
  }

  @Post("connectors/:id/disconnect")
  async disconnect(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return disconnectConnector(db, ctx, id);
  }

  @Get("oauth/callback")
  async callback(
    @Query() q: { state?: string; code?: string; shop_id?: string; error?: string },
  ) {
    const db = await getDb();
    const state = String(q?.state ?? "").trim();
    if (state) {
      const st = await db.query<{ company_id: string }>(
        `SELECT company_id FROM ecommerce_oauth_states WHERE state = $1`,
        [state],
      );
      if (st.rows.length) await requireAddon(db, st.rows[0].company_id, "smartlink-ecommerce");
    }
    return oauthCallback(db, q ?? {});
  }
}
