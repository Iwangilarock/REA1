import { Module } from "@nestjs/common";
import { LedgerController } from "./ledger.controller.js";
import { CashController } from "./cash.controller.js";
import { PurchasingController } from "./purchasing.controller.js";
import { SalesController } from "./sales.controller.js";
import { InventoryController } from "./inventory.controller.js";
import { ManufacturingController } from "./manufacturing.controller.js";
import { FixedAssetsController } from "./fixed-assets.controller.js";
import { FxController } from "./fx.controller.js";
import { MarketplaceController } from "./marketplace.controller.js";

@Module({
  controllers: [LedgerController, CashController, PurchasingController, SalesController, InventoryController, ManufacturingController, FixedAssetsController, FxController, MarketplaceController],
})
export class LedgerModule {}
