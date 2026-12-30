-- F221: PPh 23 item-level pada baris faktur penjualan
ALTER TABLE sales_invoice_lines ADD COLUMN IF NOT EXISTS pph23_object_code TEXT NOT NULL DEFAULT '';
ALTER TABLE sales_invoice_lines ADD COLUMN IF NOT EXISTS pph23_rate NUMERIC(8,4) NULL;
ALTER TABLE sales_invoice_lines ADD COLUMN IF NOT EXISTS pph23_base NUMERIC(20,4) NOT NULL DEFAULT 0;
ALTER TABLE sales_invoice_lines ADD COLUMN IF NOT EXISTS pph23_amount NUMERIC(20,4) NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_sales_invoice_lines_pph23 ON sales_invoice_lines(company_id, pph23_object_code) WHERE pph23_amount > 0;
