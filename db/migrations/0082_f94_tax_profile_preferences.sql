ALTER TABLE company_settings
  ADD COLUMN IF NOT EXISTS tax_address_source TEXT NOT NULL DEFAULT 'INVOICE'
    CHECK (tax_address_source IN ('CUSTOMER', 'INVOICE')),
  ADD COLUMN IF NOT EXISTS include_tax_invoice_number BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS include_purchase_order_number BOOLEAN NOT NULL DEFAULT false;
