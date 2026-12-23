import { Module } from "@nestjs/common";
import { AuthModule } from "./auth/auth.module.js";
import { LedgerModule } from "./ledger/ledger.module.js";

@Module({
  imports: [AuthModule, LedgerModule],
})
export class AppModule {}
