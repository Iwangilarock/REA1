import { Module } from "@nestjs/common";
import { LedgerController } from "./ledger.controller.js";
import { CashController } from "./cash.controller.js";
import { PurchasingController } from "./purchasing.controller.js";

@Module({
  controllers: [LedgerController, CashController, PurchasingController],
})
export class LedgerModule {}
