import { Module } from "@nestjs/common";
import { LedgerController } from "./ledger.controller.js";
import { CashController } from "./cash.controller.js";
import { PurchasingController } from "./purchasing.controller.js";
import { PurchaseRequisitionController } from "./purchase-requisition.controller.js";
import { EmployeeLoanController } from "./employee-loan.controller.js";
import { BankLoanController } from "./bank-loan.controller.js";
import { SalesController } from "./sales.controller.js";
import { SalesAdvancedController } from "./sales-advanced.controller.js";
import { SalesExtrasController } from "./sales-extras.controller.js";
import { UnitsBrandsController } from "./units-brands.controller.js";
import { SmartlinkController } from "./smartlink.controller.js";
import { SmartlinkLiveController } from "./smartlink-live.controller.js";
import { DjpController } from "./djp.controller.js";
import { PurchasingExtrasController } from "./purchasing-extras.controller.js";
import { InventoryExtrasController } from "./inventory-extras.controller.js";
import { CheckinTradeController } from "./checkin-trade.controller.js";
import { EcommerceOauthController } from "./ecommerce-oauth.controller.js";
import { SalesRemainingController } from "./sales-remaining.controller.js";
import { InventoryController } from "./inventory.controller.js";
import { ManufacturingController } from "./manufacturing.controller.js";
import { FixedAssetsController } from "./fixed-assets.controller.js";
import { PrepaidExpensesController } from "./prepaid-expenses.controller.js";
import { FxController } from "./fx.controller.js";
import { MarketplaceController } from "./marketplace.controller.js";
import { SettingsController } from "./settings.controller.js";
import { ReportsController } from "./reports.controller.js";
import { TaxController } from "./tax.controller.js";
import { DownPaymentsController } from "./down-payments.controller.js";
import { MiscController } from "./misc.controller.js";
import { PeriodClosingsController } from "./period-closings.controller.js";
import { MasterDataController } from "./master-data.controller.js";
import { NumberingController } from "./numbering.controller.js";
import { RecurringController } from "./recurring.controller.js";
import { MonthEndController } from "./month-end.controller.js";
import { DimensionsController } from "./dimensions.controller.js";
import { AccessController } from "./access.controller.js";
import { ApprovalController } from "./approval.controller.js";
import { ContractorController } from "./contractor.controller.js";
import { IntegrationsController } from "./integrations.controller.js";
import { PrintController } from "./print.controller.js";
import { CustomAttributeController } from "./custom-attribute.controller.js";
import { OAuthController } from "./oauth.controller.js";

@Module({
  controllers: [
    LedgerController,
    CashController,
    PurchasingController,
    PurchaseRequisitionController,
    EmployeeLoanController,
    BankLoanController,
    SalesController,
    SalesAdvancedController,
    SalesExtrasController,
    UnitsBrandsController,
    SmartlinkController, SalesRemainingController, SmartlinkLiveController, DjpController, PurchasingExtrasController, InventoryExtrasController, CheckinTradeController, EcommerceOauthController,
    InventoryController,
    ManufacturingController,
    FixedAssetsController,
    PrepaidExpensesController,
    FxController,
    MarketplaceController,
    SettingsController,
    ReportsController,
    TaxController,
    DownPaymentsController,
    MiscController,
    PeriodClosingsController,
    MasterDataController,
    NumberingController,
    RecurringController,
    MonthEndController,
    DimensionsController,
    AccessController,
    ApprovalController,
    ContractorController,
    IntegrationsController,
    PrintController,
    CustomAttributeController,
    OAuthController,
  ],
})
export class LedgerModule {}
