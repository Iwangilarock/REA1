// F38: controller SmartLink Tax & e-Banking real-time.
// language: TypeScript, file: src/ledger/smartlink-live.controller.ts
import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import { requireAddon } from "./addons.js";
import {
  createConnector,
  deleteConnector,
  listConnectors,
  listJobs,
  patchConnector,
  sendJob,
  submitTax,
  syncEbanking,
} from "./smartlink-live.service.js";

async function ctxOf(req: Request, addon: string, moduleName: string) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  await requireAddon(db, ctx.companyId, addon);
  await requireModulePermission(db, ctx, moduleName);
  return { db, ctx };
}

@Controller("api/v1/smartlink")
export class SmartlinkLiveController {
  @Get("connectors")
  async connectors(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req, "smartlink-tax", "tax");
    return listConnectors(db, ctx.companyId);
  }

  @Post("connectors")
  async createConnector(
    @Req() req: Request,
    @Body()
    body: {
      kind?: string;
      provider?: string;
      endpoint?: string;
      apiKey?: string;
      bankAccountId?: string;
      enabled?: boolean;
    },
  ) {
    const addon = body?.kind === "EBANKING" ? "smartlink-ebanking" : "smartlink-tax";
    const { db, ctx } = await ctxOf(req, addon, "settings");
    requireWrite(ctx);
    return createConnector(db, ctx, body ?? {});
  }

  @Patch("connectors/:id")
  async patchConnector(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { endpoint?: string; apiKey?: string; enabled?: boolean; bankAccountId?: string },
  ) {
    const { db, ctx } = await ctxOf(req, "smartlink-tax", "settings");
    requireWrite(ctx);
    return patchConnector(db, ctx, id, body ?? {});
  }

  @Delete("connectors/:id")
  async deleteConnector(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req, "smartlink-tax", "settings");
    requireWrite(ctx);
    return deleteConnector(db, ctx, id);
  }

  @Post("tax/submit")
  async submitTax(
    @Req() req: Request,
    @Body() body: { kind?: string; month?: string; direction?: string; priorCredit?: string | number },
  ) {
    const { db, ctx } = await ctxOf(req, "smartlink-tax", "tax");
    requireWrite(ctx);
    return submitTax(db, ctx, body ?? {});
  }

  @Get("tax/jobs")
  async jobs(@Req() req: Request, @Query("kind") kind?: string) {
    const { db, ctx } = await ctxOf(req, "smartlink-tax", "tax");
    return listJobs(db, ctx.companyId, kind);
  }

  @Post("tax/jobs/:id/send")
  async send(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req, "smartlink-tax", "tax");
    requireWrite(ctx);
    return sendJob(db, ctx, id);
  }

  @Post("ebanking/sync")
  async sync(
    @Req() req: Request,
    @Body() body: { connectorId?: string; bankAccountId?: string },
  ) {
    const { db, ctx } = await ctxOf(req, "smartlink-ebanking", "settings");
    requireWrite(ctx);
    return syncEbanking(db, ctx, body ?? {});
  }
}
