-- F205: pemotongan PPh 4(2)/22/15/24/26 oleh pelanggan pada penerimaan penjualan
ALTER TABLE sales_receipts ADD COLUMN IF NOT EXISTS pph_final_withholding_id UUID NULL;
