import { Module } from "@nestjs/common";
import { LedgerController } from "./ledger.controller.js";
import { CashController } from "./cash.controller.js";
import { PurchasingController } from "./purchasing.controller.js";
import { SalesController } from "./sales.controller.js";
import { InventoryController } from "./inventory.controller.js";
import { ManufacturingController } from "./manufacturing.controller.js";
import { FixedAssetsController } from "./fixed-assets.controller.js";

@Module({
  controllers: [LedgerController, CashController, PurchasingController, SalesController, InventoryController, ManufacturingController, FixedAssetsController],
})
export class LedgerModule {}
