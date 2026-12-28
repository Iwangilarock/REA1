import { Body, Controller, Delete, Get, Param, Post, Put, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import {
  createAccessGroup,
  createCompanyUser,
  createUserInvitation,
  deleteAccessGroup,
  deleteCompanyUser,
  getGroupPermissions,
  listAccessGroups,
  listCompanyUsers,
  listUserInvitations,
  requireAdmin,
  revokeUserInvitation,
  setGroupPermissions,
  updateAccessGroup,
  updateCompanyUser,
} from "./access.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class AccessController {
  // ---------------------------------------------------------- Groups

  @Get("access-groups")
  async listGroups(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    return listAccessGroups(db, ctx.companyId);
  }

  @Post("access-groups")
  async createGroup(
    @Req() req: Request,
    @Body() body: { name?: string; allowOverBudget?: boolean; isActive?: boolean },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    requireAdmin(ctx);
    return createAccessGroup(db, ctx, body ?? {});
  }

  @Put("access-groups/:id")
  async updateGroup(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { name?: string; allowOverBudget?: boolean; isActive?: boolean },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    requireAdmin(ctx);
    return updateAccessGroup(db, ctx, id, body ?? {});
  }

  @Delete("access-groups/:id")
  async deleteGroup(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    requireAdmin(ctx);
    return deleteAccessGroup(db, ctx, id);
  }

  @Get("access-groups/:id/permissions")
  async getPermissions(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    return getGroupPermissions(db, ctx.companyId, id);
  }

  @Put("access-groups/:id/permissions")
  async setPermissions(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { permissions?: Record<string, boolean> },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    requireAdmin(ctx);
    return setGroupPermissions(db, ctx, id, body ?? {});
  }

  // ---------------------------------------------------------- Company users

  @Get("companies/:companyId/users")
  async listUsers(@Req() req: Request, @Param("companyId") companyId: string) {
    const { db, ctx } = await ctxOf(req);
    return listCompanyUsers(db, ctx, companyId);
  }

  @Post("companies/:companyId/users")
  async createUser(
    @Req() req: Request,
    @Param("companyId") companyId: string,
    @Body() body: { email?: string; phone?: string; role?: string; groupId?: string | null; branchIds?: string[] },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return createCompanyUser(db, ctx, companyId, body ?? {});
  }

  @Put("companies/:companyId/users/:userId")
  async updateUser(
    @Req() req: Request,
    @Param("companyId") companyId: string,
    @Param("userId") userId: string,
    @Body() body: { role?: string; groupId?: string | null; branchIds?: string[] },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return updateCompanyUser(db, ctx, companyId, userId, body ?? {});
  }

  @Delete("companies/:companyId/users/:userId")
  async deleteUser(
    @Req() req: Request,
    @Param("companyId") companyId: string,
    @Param("userId") userId: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return deleteCompanyUser(db, ctx, companyId, userId);
  }

  // ---------------------------------------------------------- User invitations

  @Get("companies/:companyId/user-invitations")
  async listInvitations(@Req() req: Request, @Param("companyId") companyId: string) {
    const { db, ctx } = await ctxOf(req);
    return listUserInvitations(db, ctx, companyId);
  }

  @Post("companies/:companyId/user-invitations")
  async createInvitation(
    @Req() req: Request,
    @Param("companyId") companyId: string,
    @Body() body: { email?: string; phone?: string; role?: string; groupId?: string | null; branchIds?: string[] },
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return createUserInvitation(db, ctx, companyId, body ?? {});
  }

  @Delete("companies/:companyId/user-invitations/:invitationId")
  async revokeInvitation(
    @Req() req: Request,
    @Param("companyId") companyId: string,
    @Param("invitationId") invitationId: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    requireWrite(ctx);
    return revokeUserInvitation(db, ctx, companyId, invitationId);
  }
}
