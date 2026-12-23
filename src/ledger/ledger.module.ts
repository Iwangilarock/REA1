import { Module } from "@nestjs/common";
import { LedgerController } from "./ledger.controller.js";
import { CashController } from "./cash.controller.js";

@Module({
  controllers: [LedgerController, CashController],
})
export class LedgerModule {}
