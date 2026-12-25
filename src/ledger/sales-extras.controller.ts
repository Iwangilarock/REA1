// F34: endpoint tukar faktur, klaim pelanggan, pengepakan barang.
// language: TypeScript, file: src/ledger/sales-extras.controller.ts
import { Body, Controller, Get, Param, Patch, Post, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import {
  createCustomerClaim,
  createInvoiceExchange,
  createPacking,
  getCustomerClaim,
  getInvoiceExchange,
  getPacking,
  listCustomerClaims,
  listInvoiceExchanges,
  listPackings,
  postPacking,
  updatePacking,
  voidCustomerClaim,
  voidInvoiceExchange,
  voidPacking,
} from "./sales-extras.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class SalesExtrasController {
  // ---------------------------------------------------------- Tukar Faktur
  @Get("invoice-exchanges")
  async listInvoiceExchanges(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return listInvoiceExchanges(db, ctx.companyId);
  }

  @Post("invoice-exchanges")
  async createInvoiceExchange(
    @Req() req: Request,
    @Body() body: { date?: string; salesInvoiceId?: string; purchaseInvoiceId?: string; amount?: string | number; memo?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return createInvoiceExchange(db, ctx, body);
  }

  @Get("invoice-exchanges/:id")
  async getInvoiceExchange(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return getInvoiceExchange(db, ctx.companyId, id);
  }

  @Post("invoice-exchanges/:id/void")
  async voidInvoiceExchange(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return voidInvoiceExchange(db, ctx, id);
  }

  // ---------------------------------------------------------- Klaim Pelanggan
  @Get("customer-claims")
  async listCustomerClaims(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return listCustomerClaims(db, ctx.companyId);
  }

  @Post("customer-claims")
  async createCustomerClaim(
    @Req() req: Request,
    @Body() body: {
      date?: string;
      customerName?: string;
      salesInvoiceId?: string;
      itemId?: string;
      description?: string;
      qty?: string | number;
      amount?: string | number;
      settlement?: string;
      memo?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return createCustomerClaim(db, ctx, body);
  }

  @Get("customer-claims/:id")
  async getCustomerClaim(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return getCustomerClaim(db, ctx.companyId, id);
  }

  @Post("customer-claims/:id/void")
  async voidCustomerClaim(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return voidCustomerClaim(db, ctx, id);
  }

  // ---------------------------------------------------------- Pengepakan Barang
  @Get("packings")
  async listPackings(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return listPackings(db, ctx.companyId);
  }

  @Post("packings")
  async createPacking(
    @Req() req: Request,
    @Body() body: {
      date?: string;
      customerName?: string;
      salesInvoiceId?: string;
      address?: string;
      courier?: string;
      trackingNo?: string;
      memo?: string;
      items?: { itemId?: string; description?: string; qty?: string | number; note?: string }[];
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return createPacking(db, ctx, body);
  }

  @Get("packings/:id")
  async getPacking(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    return getPacking(db, ctx.companyId, id);
  }

  @Patch("packings/:id")
  async updatePacking(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: {
      date?: string;
      customerName?: string;
      salesInvoiceId?: string | null;
      address?: string;
      courier?: string;
      trackingNo?: string;
      memo?: string;
      items?: { itemId?: string; description?: string; qty?: string | number; note?: string }[];
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return updatePacking(db, ctx, id, body);
  }

  @Post("packings/:id/post")
  async postPacking(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return postPacking(db, ctx, id);
  }

  @Post("packings/:id/void")
  async voidPacking(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "sales");
    requireWrite(ctx);
    return voidPacking(db, ctx, id);
  }
}
