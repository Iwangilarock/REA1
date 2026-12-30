-- F230: bukti potong PPh 23 otomatis dari potongan faktur (penjualan/pembelian).
ALTER TABLE pph23_withholdings ALTER COLUMN bank_account_id DROP NOT NULL;
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS pph23_withholding_id UUID NULL;
ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS pph23_withholding_id UUID NULL;
