import { Body, Controller, Get, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, login, register } from "./auth.service.js";

@Controller("api/v1/auth")
export class AuthController {
  @Post("register")
  async register(@Body() body: { email: string; password: string; companyName: string }) {
    return register(await getDb(), body);
  }

  @Post("login")
  async login(@Body() body: { email: string; password: string; companyId?: string }) {
    return login(await getDb(), body);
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
}

export function header(req: Request, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}
