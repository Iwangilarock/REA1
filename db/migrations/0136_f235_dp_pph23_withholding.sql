-- F235: pemotongan PPh 23 atas uang muka (DP) penjualan/pembelian.
ALTER TABLE sales_down_payments ADD COLUMN IF NOT EXISTS withholding_amount NUMERIC(20,4) NOT NULL DEFAULT 0;
ALTER TABLE sales_down_payments ADD COLUMN IF NOT EXISTS withholding_number TEXT NOT NULL DEFAULT '';
ALTER TABLE sales_down_payments ADD COLUMN IF NOT EXISTS pph23_withholding_id UUID;
ALTER TABLE purchase_down_payments ADD COLUMN IF NOT EXISTS withholding_amount NUMERIC(20,4) NOT NULL DEFAULT 0;
ALTER TABLE purchase_down_payments ADD COLUMN IF NOT EXISTS withholding_number TEXT NOT NULL DEFAULT '';
ALTER TABLE purchase_down_payments ADD COLUMN IF NOT EXISTS pph23_withholding_id UUID;
