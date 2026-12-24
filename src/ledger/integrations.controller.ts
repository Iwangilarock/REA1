import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import { requireAddon } from "./addons.js";
import {
  convertProforma,
  createApiToken,
  createCalendarEvent,
  createEpaymentLink,
  createFavorite,
  createFinancialCategory,
  createProforma,
  createVaBill,
  deleteCalendarEvent,
  deleteFavorite,
  deleteFinancialCategory,
  deleteProforma,
  getAccountFinancialCategory,
  getCalendar,
  getContactDetail,
  getEpaymentLinkByToken,
  getEpaymentLinkPublic,
  getFavorite,
  getProforma,
  getPsak118,
  importBankStatement,
  importEcommerceOrders,
  incomeStatementPsak118,
  listAddons,
  listApiTokens,
  listBankStatements,
  listCalendarEvents,
  listEcommerceOrders,
  listEpaymentLinks,
  listFavorites,
  listFinancialCategories,
  listProformas,
  listVaBills,
  matchBankStatement,
  notifyVaPayment,
  payEpaymentLink,
  revokeApiToken,
  setAccountFinancialCategory,
  setAddon,
  setPsak118,
  updateCalendarEvent,
  updateFavorite,
  updateFinancialCategory,
  voidProforma,
} from "./integrations.service.js";

async function ctxOf(req: Request, module: string, addon?: string) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  if (addon) await requireAddon(db, ctx.companyId, addon);
  await requireModulePermission(db, ctx, module);
  return { db, ctx };
}

@Controller("api/v1")
export class IntegrationsController {
  // ---------------------------------------------------------- C1 Contacts

  @Get("contacts/:id")
  async getContact(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req, "masters");
    return getContactDetail(db, ctx.companyId, id);
  }

  // ---------------------------------------------------------- C2 Favorites

  @Get("favorite-transactions")
  async listFavorites(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req, "masters");
    return listFavorites(db, ctx.companyId, ctx.userId);
  }

  @Post("favorite-transactions")
  async createFavorite(
    @Req() req: Request,
    @Body() body: { name?: string; module?: string; payload?: unknown },
  ) {
    const { db, ctx } = await ctxOf(req, "masters");
    requireWrite(ctx);
    return createFavorite(db, ctx, body ?? {});
  }

  @Get("favorite-transactions/:id")
  async getFavorite(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req, "masters");
    return getFavorite(db, ctx.companyId, ctx.userId, id);
  }

  @Put("favorite-transactions/:id")
  async updateFavorite(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { name?: string; payload?: unknown },
  ) {
    const { db, ctx } = await ctxOf(req, "masters");
    requireWrite(ctx);
    return updateFavorite(db, ctx, id, body ?? {});
  }

  @Delete("favorite-transactions/:id")
  async deleteFavorite(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req, "masters");
    requireWrite(ctx);
    return deleteFavorite(db, ctx, id);
  }

  // ---------------------------------------------------------- C3 Calendar

  @Get("calendar-events")
  async listCalendarEvents(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req, "masters");
    return listCalendarEvents(db, ctx.companyId, from, to);
  }

  @Post("calendar-events")
  async createCalendarEvent(
    @Req() req: Request,
    @Body()
    body: {
      title?: string;
      date?: string;
      startTime?: string;
      endTime?: string;
      description?: string;
      color?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req, "masters");
    requireWrite(ctx);
    return createCalendarEvent(db, ctx, body ?? {});
  }

  @Put("calendar-events/:id")
  async updateCalendarEvent(
    @Req() req: Request,
    @Param("id") id: string,
    @Body()
    body: {
      title?: string;
      date?: string;
      startTime?: string;
      endTime?: string;
      description?: string;
      color?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req, "masters");
    requireWrite(ctx);
    return updateCalendarEvent(db, ctx, id, body ?? {});
  }

  @Delete("calendar-events/:id")
  async deleteCalendarEvent(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req, "masters");
    requireWrite(ctx);
    return deleteCalendarEvent(db, ctx, id);
  }

  @Get("calendar")
  async calendar(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req, "masters");
    return getCalendar(db, ctx.companyId, from, to);
  }

  // ---------------------------------------------------------- C4 Proforma

  @Post("proforma-invoices")
  async createProforma(
    @Req() req: Request,
    @Body()
    body: {
      date?: string;
      customerName?: string;
      memo?: string;
      lines?: { description?: string; qty?: string | number; unitPrice?: string | number; itemId?: string }[];
    },
  ) {
    const { db, ctx } = await ctxOf(req, "sales");
    requireWrite(ctx);
    return createProforma(db, ctx, body ?? {});
  }

  @Get("proforma-invoices")
  async listProformas(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req, "sales");
    return listProformas(db, ctx.companyId);
  }

  @Get("proforma-invoices/:id")
  async getProforma(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req, "sales");
    return getProforma(db, ctx.companyId, id);
  }

  @Post("proforma-invoices/:id/void")
  async voidProforma(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req, "sales");
    requireWrite(ctx);
    return voidProforma(db, ctx, id);
  }

  @Post("proforma-invoices/:id/convert")
  async convertProforma(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { date?: string; customerName?: string; memo?: string; taxAmount?: string | number },
  ) {
    const { db, ctx } = await ctxOf(req, "sales");
    requireWrite(ctx);
    return convertProforma(db, ctx, id, body ?? {});
  }

  @Delete("proforma-invoices/:id")
  async deleteProforma(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req, "sales");
    requireWrite(ctx);
    return deleteProforma(db, ctx, id);
  }

  // ---------------------------------------------------------- C5 PSAK 118

  @Get("financial-categories")
  async listFinancialCategories(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req, "settings", "psak118");
    return listFinancialCategories(db, ctx.companyId);
  }

  @Post("financial-categories")
  async createFinancialCategory(
    @Req() req: Request,
    @Body() body: { code?: string; name?: string; classification?: string; sortOrder?: number | string },
  ) {
    const { db, ctx } = await ctxOf(req, "settings", "psak118");
    requireWrite(ctx);
    return createFinancialCategory(db, ctx, body ?? {});
  }

  @Put("financial-categories/:id")
  async updateFinancialCategory(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { code?: string; name?: string; classification?: string; sortOrder?: number | string },
  ) {
    const { db, ctx } = await ctxOf(req, "settings");
    requireWrite(ctx);
    return updateFinancialCategory(db, ctx, id, body ?? {});
  }

  @Delete("financial-categories/:id")
  async deleteFinancialCategory(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req, "settings");
    requireWrite(ctx);
    return deleteFinancialCategory(db, ctx, id);
  }

  @Put("accounts/:accountId/financial-category")
  async setAccountFinancialCategory(
    @Req() req: Request,
    @Param("accountId") accountId: string,
    @Body() body: { financialCategoryId?: string | null },
  ) {
    const { db, ctx } = await ctxOf(req, "settings", "psak118");
    requireWrite(ctx);
    return setAccountFinancialCategory(db, ctx, accountId, body ?? {});
  }

  @Get("accounts/:accountId/financial-category")
  async getAccountFinancialCategory(@Req() req: Request, @Param("accountId") accountId: string) {
    const { db, ctx } = await ctxOf(req, "settings", "psak118");
    return getAccountFinancialCategory(db, ctx.companyId, accountId);
  }

  @Get("settings/psak118")
  async getPsak118(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req, "settings", "psak118");
    return getPsak118(db, ctx.companyId);
  }

  @Put("settings/psak118")
  async setPsak118(@Req() req: Request, @Body() body: { enabled?: unknown }) {
    const { db, ctx } = await ctxOf(req, "settings", "psak118");
    requireWrite(ctx);
    return setPsak118(db, ctx, body ?? {});
  }

  @Get("reports/income-statement-psak118")
  async incomeStatementPsak118(
    @Req() req: Request,
    @Query("from") from?: string,
    @Query("to") to?: string,
  ) {
    const { db, ctx } = await ctxOf(req, "reports", "psak118");
    return incomeStatementPsak118(db, ctx.companyId, from, to);
  }

  // ---------------------------------------------------------- C7 Add-ons

  @Get("addons")
  async listAddons(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req, "settings");
    return listAddons(db, ctx.companyId);
  }

  @Get("addons/store")
  async addonStore(@Req() req: Request) {
    await ctxOf(req, "settings");
    return {
      data: [],
      placeholder: true,
      message: "Katalog Accurate Store belum tersedia (placeholder).",
    };
  }

  @Put("addons/:code")
  async setAddon(@Req() req: Request, @Param("code") code: string, @Body() body: { enabled?: unknown }) {
    const { db, ctx } = await ctxOf(req, "settings");
    requireWrite(ctx);
    return setAddon(db, ctx, code, body ?? {});
  }

  // ---------------------------------------------------------- C8 SmartLink

  @Post("integrations/ecommerce/import")
  async importEcommerceOrders(
    @Req() req: Request,
    @Body()
    body: {
      orders?: {
        externalId?: string;
        date?: string;
        customerName?: string;
        items?: { sku?: string; qty?: string | number; unitPrice?: string | number }[];
      }[];
      createSalesOrder?: boolean;
    },
  ) {
    const { db, ctx } = await ctxOf(req, "settings", "smartlink-ecommerce");
    requireWrite(ctx);
    return importEcommerceOrders(db, ctx, body ?? {});
  }

  @Get("integrations/ecommerce/orders")
  async listEcommerceOrders(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req, "settings", "smartlink-ecommerce");
    return listEcommerceOrders(db, ctx.companyId);
  }

  @Post("integrations/ebanking/import")
  async importBankStatement(
    @Req() req: Request,
    @Body()
    body: {
      bankAccountId?: string;
      lines?: { date?: string; description?: string; reference?: string; amount?: string | number }[];
    },
  ) {
    const { db, ctx } = await ctxOf(req, "settings", "smartlink-ebanking");
    requireWrite(ctx);
    return importBankStatement(db, ctx, body ?? {});
  }

  @Get("integrations/ebanking/statements")
  async listBankStatements(
    @Req() req: Request,
    @Query("bankAccountId") bankAccountId?: string,
    @Query("status") status?: string,
  ) {
    const { db, ctx } = await ctxOf(req, "settings", "smartlink-ebanking");
    return listBankStatements(db, ctx.companyId, bankAccountId, status);
  }

  @Post("integrations/ebanking/statements/:id/match")
  async matchBankStatement(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { cashTransactionId?: string },
  ) {
    const { db, ctx } = await ctxOf(req, "settings", "smartlink-ebanking");
    requireWrite(ctx);
    return matchBankStatement(db, ctx, id, body ?? {});
  }

  @Post("integrations/va/bills")
  async createVaBill(
    @Req() req: Request,
    @Body() body: { customerName?: string; description?: string; amount?: string | number; vaNumber?: string },
  ) {
    const { db, ctx } = await ctxOf(req, "settings", "smartlink-va");
    requireWrite(ctx);
    return createVaBill(db, ctx, body ?? {});
  }

  @Get("integrations/va/bills")
  async listVaBills(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req, "settings", "smartlink-va");
    return listVaBills(db, ctx.companyId);
  }

  @Post("integrations/va/notify")
  async notifyVaPayment(
    @Req() req: Request,
    @Body() body: { vaNumber?: string; amount?: string | number; reference?: string },
  ) {
    const { db, ctx } = await ctxOf(req, "settings", "smartlink-va");
    requireWrite(ctx);
    return notifyVaPayment(db, ctx, body ?? {});
  }

  @Post("integrations/epayment/links")
  async createEpaymentLink(
    @Req() req: Request,
    @Body()
    body: { invoiceType?: string; invoiceId?: string | null; amount?: string | number; description?: string },
  ) {
    const { db, ctx } = await ctxOf(req, "settings", "smartlink-epayment");
    requireWrite(ctx);
    return createEpaymentLink(db, ctx, body ?? {});
  }

  @Get("integrations/epayment/links")
  async listEpaymentLinks(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req, "settings", "smartlink-epayment");
    return listEpaymentLinks(db, ctx.companyId);
  }

  @Get("integrations/epayment/links/:token")
  async getEpaymentLink(@Req() req: Request, @Param("token") token: string) {
    const { db, ctx } = await ctxOf(req, "settings", "smartlink-epayment");
    return getEpaymentLinkByToken(db, ctx.companyId, token);
  }

  @Post("integrations/epayment/links/:id/pay")
  async payEpaymentLink(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { reference?: string },
  ) {
    const { db, ctx } = await ctxOf(req, "settings", "smartlink-epayment");
    requireWrite(ctx);
    return payEpaymentLink(db, ctx, id, body ?? {});
  }

  @Get("epayment/public/:token")
  async publicEpaymentLink(@Param("token") token: string) {
    const db = await getDb();
    return getEpaymentLinkPublic(db, token);
  }

  // ---------------------------------------------------------- C10 API tokens

  @Post("api-tokens")
  async createApiToken(@Req() req: Request, @Body() body: { name?: string; scopes?: string }) {
    const { db, ctx } = await ctxOf(req, "settings");
    requireWrite(ctx);
    return createApiToken(db, ctx, body ?? {});
  }

  @Get("api-tokens")
  async listApiTokens(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req, "settings");
    return listApiTokens(db, ctx.companyId);
  }

  @Delete("api-tokens/:id")
  async revokeApiToken(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req, "settings");
    requireWrite(ctx);
    return revokeApiToken(db, ctx, id);
  }
}
