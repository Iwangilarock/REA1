-- F229: PPh 23 item-level pada faktur pembelian (mirror F221 untuk faktur penjualan)
ALTER TABLE purchase_invoice_lines ADD COLUMN IF NOT EXISTS pph23_object_code TEXT NOT NULL DEFAULT '';
ALTER TABLE purchase_invoice_lines ADD COLUMN IF NOT EXISTS pph23_rate NUMERIC(8,4) NULL;
ALTER TABLE purchase_invoice_lines ADD COLUMN IF NOT EXISTS pph23_base NUMERIC(20,4) NOT NULL DEFAULT 0;
ALTER TABLE purchase_invoice_lines ADD COLUMN IF NOT EXISTS pph23_amount NUMERIC(20,4) NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_pil_pph23 ON purchase_invoice_lines (company_id, pph23_object_code) WHERE pph23_amount > 0;

ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS withholding_amount NUMERIC(20,4) NOT NULL DEFAULT 0;
ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS withholding_number TEXT NOT NULL DEFAULT '';
