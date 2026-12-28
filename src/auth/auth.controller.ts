import { Body, Controller, Get, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { requireAddon } from "../ledger/addons.js";
import {
  acceptInvitation,
  authenticate,
  disable2fa,
  enable2fa,
  get2faStatus,
  login,
  register,
  setup2fa,
} from "./auth.service.js";

@Controller("api/v1/auth")
export class AuthController {
  @Post("register")
  async register(@Body() body: { email: string; password: string; companyName: string }) {
    return register(await getDb(), body);
  }

  @Post("login")
  async login(@Body() body: { email: string; password: string; companyId?: string; code?: string; totp?: string }) {
    return login(await getDb(), body);
  }

  @Post("accept-invitation")
  async acceptInvite(@Body() body: { token?: string; password?: string; email?: string }) {
    return acceptInvitation(await getDb(), body ?? {});
  }

  @Get("me")
  async me(@Req() req: Request) {
    const db = await getDb();
    const ctx = await authenticate(
      db,
      req.headers.authorization,
      header(req, "x-company-id"),
    );
    return ctx;
  }

  @Get("2fa")
  async status(@Req() req: Request) {
    const db = await getDb();
    const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
    return get2faStatus(db, ctx.userId);
  }

  @Post("2fa/setup")
  async setup(@Req() req: Request) {
    const db = await getDb();
    const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
    await requireAddon(db, ctx.companyId, "two-factor");
    return setup2fa(db, ctx.userId, ctx.email);
  }

  @Post("2fa/enable")
  async enable(@Req() req: Request, @Body() body: { code?: string }) {
    const db = await getDb();
    const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
    await requireAddon(db, ctx.companyId, "two-factor");
    return enable2fa(db, ctx.userId, body?.code);
  }

  @Post("2fa/disable")
  async disable(@Req() req: Request, @Body() body: { code?: string }) {
    const db = await getDb();
    const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
    await requireAddon(db, ctx.companyId, "two-factor");
    return disable2fa(db, ctx.userId, body?.code);
  }
}

export function header(req: Request, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}
