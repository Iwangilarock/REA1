-- F223: PPN pada uang muka (DP) penjualan/pembelian + faktur pajak uang muka & pelunasan.
ALTER TABLE sales_down_payments ADD COLUMN IF NOT EXISTS tax_id UUID;
ALTER TABLE sales_down_payments ADD COLUMN IF NOT EXISTS tax_amount NUMERIC(20,4) NOT NULL DEFAULT 0;
ALTER TABLE purchase_down_payments ADD COLUMN IF NOT EXISTS tax_id UUID;
ALTER TABLE purchase_down_payments ADD COLUMN IF NOT EXISTS tax_amount NUMERIC(20,4) NOT NULL DEFAULT 0;

ALTER TABLE tax_invoices ADD COLUMN IF NOT EXISTS is_down_payment BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE tax_invoices ADD COLUMN IF NOT EXISTS down_payment_id UUID;
ALTER TABLE tax_invoices ADD COLUMN IF NOT EXISTS down_payment_tax_invoice_id UUID REFERENCES tax_invoices(id);

CREATE UNIQUE INDEX IF NOT EXISTS tax_invoices_down_payment_uidx
  ON tax_invoices (company_id, down_payment_id)
  WHERE down_payment_id IS NOT NULL AND status NOT IN ('REPLACED', 'VOID');
CREATE UNIQUE INDEX IF NOT EXISTS tax_invoices_dp_reference_uidx
  ON tax_invoices (company_id, down_payment_tax_invoice_id)
  WHERE down_payment_tax_invoice_id IS NOT NULL AND status NOT IN ('REPLACED', 'VOID');
