import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { getDb } from "../db.js";
import { authenticate, requireModulePermission, requireWrite } from "../auth/auth.service.js";
import { header } from "../auth/auth.controller.js";
import { LedgerError } from "../ledger.js";
import { createApprovalRequest, needsApproval } from "./approval.service.js";
import { assertModuleEnabled } from "./module-preferences.service.js";
import {
  deleteItemBundleComponent,
  listItemBundles,
  setItemBundles,
} from "./item-bundles.service.js";
import {
  countStockOpname,
  createItem,
  createItemAdjustment,
  createItemTransfer,
  createStockOpname,
  createWarehouse,
  generateRequisitionsFromMinimum,
  getItem as getItemWithAttributes,
  getItemLayers,
  getItemRow,
  getStockOpname,
  importStockOpname,
  listExpiringLots,
  listItemLocations,
  listItemLots,
  listItems,
  listItemTransfers,
  listStockOpnames,
  listWarehouses,
  postStockOpname,
  serialNumbersReport,
  stockByWarehouseReport,
  stockMinimumReport,
  stockReport,
  updateItem,
  updateWarehouse,
  voidItemTransfer,
  voidStockOpname,
} from "./inventory.service.js";

async function ctxOf(req: Request) {
  const db = await getDb();
  const ctx = await authenticate(db, req.headers.authorization, header(req, "x-company-id"));
  return { db, ctx };
}

@Controller("api/v1")
export class InventoryController {
  @Post("items")
  async createItem(
    @Req() req: Request,
    @Body()
    body: { code: string; name: string; unit?: string; sellingPrice?: string | number; costMethod?: string; minQty?: string | number; categoryId?: string | null; brand?: string; trackSerial?: boolean; trackBatch?: boolean; reorderQty?: string | number; preferredSupplierId?: string | null; taxCodeRef?: string; salesTaxId?: string | null; purchaseTaxId?: string | null; attributes?: Record<string, unknown> },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    requireWrite(ctx);
    return createItem(db, ctx, body);
  }

  @Get("items")
  async listItems(@Req() req: Request, @Query("brandId") brandId?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    return listItems(db, ctx.companyId, { brandId });
  }

  @Get("items/:id")
  async getItem(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    const row: any = await getItemWithAttributes(db, ctx.companyId, id);
    return {
      ...row,
      categoryId: row.category_id,
      categoryName: row.category_name,
      brand: row.brand,
      brandId: row.brand_id,
      brandName: row.brand_name ?? row.brand,
      taxCodeRef: row.tax_code_ref ?? "",
      salesTaxId: row.sales_tax_id ?? null,
      salesTaxCode: row.sales_tax_code ?? "",
      salesTaxRate: row.sales_tax_rate ?? null,
      purchaseTaxId: row.purchase_tax_id ?? null,
      purchaseTaxCode: row.purchase_tax_code ?? "",
      purchaseTaxRate: row.purchase_tax_rate ?? null,
      attributes: row.attributes ?? [],
    };
  }

  @Patch("items/:id")
  async updateItem(
    @Req() req: Request,
    @Param("id") id: string,
    @Body()
    body: { code?: string; name?: string; unit?: string; sellingPrice?: string | number; costMethod?: string; minQty?: string | number; isActive?: boolean; categoryId?: string | null; brand?: string; trackSerial?: boolean; trackBatch?: boolean; taxCodeRef?: string; salesTaxId?: string | null; purchaseTaxId?: string | null; attributes?: Record<string, unknown> },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    requireWrite(ctx);
    return updateItem(db, ctx, id, body);
  }

  @Put("items/:id")
  async replaceItem(
    @Req() req: Request,
    @Param("id") id: string,
    @Body()
    body: { code?: string; name?: string; unit?: string; sellingPrice?: string | number; costMethod?: string; minQty?: string | number; isActive?: boolean; categoryId?: string | null; brand?: string; trackSerial?: boolean; trackBatch?: boolean; taxCodeRef?: string; salesTaxId?: string | null; purchaseTaxId?: string | null; attributes?: Record<string, unknown> },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    requireWrite(ctx);
    return updateItem(db, ctx, id, body);
  }

  @Get("items/:id/bundles")
  async getItemBundles(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    return listItemBundles(db, ctx.companyId, id);
  }

  @Put("items/:id/bundles")
  async putItemBundles(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { components?: { itemId?: string; componentItemId?: string; qty?: string | number; description?: string }[] },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    requireWrite(ctx);
    return setItemBundles(db, ctx, id, body?.components ?? []);
  }

  @Delete("items/:id/bundles/:componentId")
  async deleteItemBundle(
    @Req() req: Request,
    @Param("id") id: string,
    @Param("componentId") componentId: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    requireWrite(ctx);
    return deleteItemBundleComponent(db, ctx, id, componentId);
  }

  @Post("warehouses")
  async createWarehouse(@Req() req: Request, @Body() body: { name?: string; branchId?: string | null }) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    requireWrite(ctx);
    return createWarehouse(db, ctx, body);
  }

  @Get("warehouses")
  async listWarehouses(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    return listWarehouses(db, ctx.companyId);
  }

  @Patch("warehouses/:id")
  async updateWarehouse(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { name?: string; isActive?: boolean; branchId?: string | null },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    requireWrite(ctx);
    return updateWarehouse(db, ctx, id, body);
  }

  @Post("item-adjustments")
  async createItemAdjustment(
    @Req() req: Request,
    @Body()
    body: {
      itemId: string;
      warehouseId: string;
      date: string;
      qty: string | number;
      unitCost?: string | number;
      memo?: string;
    },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    await requireWrite(ctx);
    await assertModuleEnabled(db, ctx.companyId, "inventory");
    if (!body?.itemId || !body.warehouseId || !body.date || body.qty === undefined) {
      throw new LedgerError("itemId, warehouseId, date and qty required", 400);
    }
    if (await needsApproval(db, ctx, "stock_adjustment")) {
      return createApprovalRequest(db, ctx, body, "stock_adjustment");
    }
    return createItemAdjustment(db, ctx, body);
  }

  @Get("reports/stock")
  async stockReport(
    @Req() req: Request,
    @Query("itemId") itemId?: string,
    @Query("warehouseId") warehouseId?: string,
    @Query("date") date?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    return stockReport(db, ctx.companyId, { itemId, warehouseId, date });
  }

  @Get("items/:id/layers")
  async getItemLayers(@Req() req: Request, @Param("id") id: string, @Query("warehouseId") warehouseId?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    return getItemLayers(db, ctx.companyId, id, warehouseId);
  }

  @Get("item-locations")
  async listItemLocations(@Req() req: Request, @Query("itemId") itemId?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    return listItemLocations(db, ctx.companyId, itemId);
  }

  @Post("item-transfers")
  async createItemTransfer(
    @Req() req: Request,
    @Body()
    body: { date: string; itemId: string; fromWarehouseId: string; toWarehouseId: string; qty: string | number; memo?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    await requireWrite(ctx);
    await assertModuleEnabled(db, ctx.companyId, "inventory");
    if (!body?.date || !body.itemId || !body.fromWarehouseId || !body.toWarehouseId || body.qty === undefined) {
      throw new LedgerError("date, itemId, fromWarehouseId, toWarehouseId and qty required", 400);
    }
    if (await needsApproval(db, ctx, "stock_transfer")) {
      return createApprovalRequest(db, ctx, body, "stock_transfer");
    }
    return createItemTransfer(db, ctx, body);
  }

  @Get("item-transfers")
  async listItemTransfers(
    @Req() req: Request,
    @Query("itemId") itemId?: string,
    @Query("warehouseId") warehouseId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    return listItemTransfers(db, ctx.companyId, { itemId, warehouseId });
  }

  @Post("item-transfers/:id/void")
  async voidItemTransfer(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    requireWrite(ctx);
    return voidItemTransfer(db, ctx, id);
  }

  @Post("stock-opnames")
  async createStockOpname(
    @Req() req: Request,
    @Body() body: { date: string; warehouseId: string; memo?: string; itemIds?: string[] },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    requireWrite(ctx);
    return createStockOpname(db, ctx, body);
  }

  @Get("stock-opnames")
  async listStockOpnames(@Req() req: Request, @Query("status") status?: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    return listStockOpnames(db, ctx.companyId, { status });
  }

  @Get("stock-opnames/:id")
  async getStockOpname(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    return getStockOpname(db, ctx.companyId, id);
  }

  @Post("stock-opnames/:id/count")
  async countStockOpname(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { lines: { itemId: string; countedQty: string | number }[] },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    requireWrite(ctx);
    return countStockOpname(db, ctx, id, body);
  }

  @Post("stock-opnames/:id/import")
  async importStockOpname(
    @Req() req: Request,
    @Param("id") id: string,
    @Body() body: { contentBase64?: string; filename?: string; rows?: string[][] },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    requireWrite(ctx);
    return importStockOpname(db, ctx, id, body);
  }

  @Get("item-lots")
  async listItemLots(
    @Req() req: Request,
    @Query("itemId") itemId?: string,
    @Query("warehouseId") warehouseId?: string,
    @Query("status") status?: string,
    @Query("batchNo") batchNo?: string,
    @Query("serialNo") serialNo?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    return listItemLots(db, ctx.companyId, { itemId, warehouseId, status, batchNo, serialNo });
  }

  @Get("items/:id/lots")
  async listItemLotsById(
    @Req() req: Request,
    @Param("id") id: string,
    @Query("warehouseId") warehouseId?: string,
    @Query("status") status?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    await getItemRow(db, ctx.companyId, id);
    return listItemLots(db, ctx.companyId, { itemId: id, warehouseId, status });
  }

  @Get("reports/stock-expiring")
  async stockExpiring(
    @Req() req: Request,
    @Query("before") before?: string,
    @Query("days") days?: string,
    @Query("warehouseId") warehouseId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    return listExpiringLots(db, ctx.companyId, { before, days, warehouseId });
  }

  @Post("stock-opnames/:id/post")
  async postStockOpname(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    requireWrite(ctx);
    if (await needsApproval(db, ctx, "stock_opname")) {
      return createApprovalRequest(db, ctx, { stockOpnameId: id }, "stock_opname");
    }
    return postStockOpname(db, ctx, id);
  }

  @Post("stock-opnames/:id/void")
  async voidStockOpname(@Req() req: Request, @Param("id") id: string) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    requireWrite(ctx);
    return voidStockOpname(db, ctx, id);
  }

  @Get("reports/stock-minimum")
  async stockMinimum(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    return stockMinimumReport(db, ctx.companyId);
  }

  @Get("reports/stock-low")
  async stockLow(@Req() req: Request) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    return stockMinimumReport(db, ctx.companyId);
  }
  @Get("reports/stock-by-warehouse")
  async stockByWarehouse(
    @Req() req: Request,
    @Query("warehouseId") warehouseId?: string,
    @Query("itemId") itemId?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    return stockByWarehouseReport(db, ctx.companyId, { warehouseId, itemId });
  }

  @Get("reports/serial-numbers")
  async serialNumbers(
    @Req() req: Request,
    @Query("itemId") itemId?: string,
    @Query("warehouseId") warehouseId?: string,
    @Query("status") status?: string,
    @Query("q") q?: string,
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    return serialNumbersReport(db, ctx.companyId, { itemId, warehouseId, status, q });
  }

  @Post("purchase-requisitions/from-minimum")
  async requisitionsFromMinimum(
    @Req() req: Request,
    @Body() body: { date?: string; neededDate?: string; requestor?: string; memo?: string },
  ) {
    const { db, ctx } = await ctxOf(req);
    await requireModulePermission(db, ctx, "inventory");
    requireWrite(ctx);
    return generateRequisitionsFromMinimum(db, ctx, body ?? {});
  }
}
