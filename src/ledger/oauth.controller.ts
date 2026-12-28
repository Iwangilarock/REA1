import { Body, Controller, Delete, Get, HttpCode, Param, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import {
  createOAuthClient,
  issueOAuthToken,
  listOAuthClients,
  revokeOAuthClient,
  revokeOAuthToken,
} from "./oauth.service.js";

@Controller("api/v1")
export class OAuthController {
  @Get("oauth-clients")
  async listClients(@Req() req: Request) {
    const db = await getDb();
    const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
    await requireModulePermission(db, ctx, "settings");
    return listOAuthClients(db, ctx.companyId);
  }

  @Post("oauth-clients")
  @HttpCode(200)
  async createClient(@Req() req: Request, @Body() body: { name?: string; scopes?: string }) {
    const db = await getDb();
    const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
    await requireModulePermission(db, ctx, "settings");
    requireWrite(ctx);
    return createOAuthClient(db, ctx, body ?? {});
  }

  @Delete("oauth-clients/:id")
  async revokeClient(@Req() req: Request, @Param("id") id: string) {
    const db = await getDb();
    const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
    await requireModulePermission(db, ctx, "settings");
    requireWrite(ctx);
    return revokeOAuthClient(db, ctx, id);
  }

  @Post("oauth/token")
  @HttpCode(200)
  async token(
    @Req() req: Request,
    @Body()
    body: {
      grant_type?: string;
      grantType?: string;
      client_id?: string;
      clientId?: string;
      client_secret?: string;
      clientSecret?: string;
    },
  ) {
    const db = await getDb();
    return issueOAuthToken(db, body ?? {});
  }

  @Post("oauth/revoke")
  @HttpCode(200)
  async revokeToken(@Body() body: { token?: string }) {
    const db = await getDb();
    return revokeOAuthToken(db, body ?? {});
  }
}
