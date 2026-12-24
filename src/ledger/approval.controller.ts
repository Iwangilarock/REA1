import { Body, Controller, Get, Param, Post, Put, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import {
  approveRequest,
  batchApprove,
  getApproval,
  getApprovalSetting,
  listApprovals,
  rejectRequest,
  updateApprovalSetting,
} from "./approval.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class ApprovalController {
  @Get("approval-setting")
  async getSetting(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    return getApprovalSetting(db, ctx.companyId);
  }

  @Put("approval-setting")
  async updateSetting(@Req() req: Request, @Body() body: { enabled?: boolean }) {
    const { db, ctx } = await ctxOf(req);
    return updateApprovalSetting(db, ctx, body ?? {});
  }

  @Get("approvals")
  async list(@Req() req: Request, @Query("status") status?: string) {
    const { db, ctx } = await ctxOf(req);
    return listApprovals(db, ctx, status);
  }

  @Get("approvals/:id")
  async get(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    return getApproval(db, ctx, id);
  }

  @Post("approvals/batch-approve")
  async batchApprove(@Req() req: Request, @Body() body: { ids?: unknown }) {
    const { db, ctx } = await ctxOf(req);
    return batchApprove(db, ctx, body ?? {});
  }

  @Post("approvals/:id/approve")
  async approve(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { note?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    return approveRequest(db, ctx, id, body ?? {});
  }

  @Post("approvals/:id/reject")
  async reject(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { note?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    return rejectRequest(db, ctx, id, body ?? {});
  }
}
