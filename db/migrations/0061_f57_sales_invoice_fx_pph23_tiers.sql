-- F57: faktur penjualan - diskon bertingkat, PPh 23 dipotong, valas.
-- Nilai `total`, `tax_amount`, `discount_amount`, `gift_voucher_amount`, `withholding_amount`
-- tetap dalam IDR (basis jurnal). Nominal mata uang asli di kolom `foreign_*`.
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS discount_tiers JSONB NOT NULL DEFAULT '[]';
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS withholding_amount NUMERIC(20,4) NOT NULL DEFAULT 0;
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS withholding_number TEXT NOT NULL DEFAULT '';
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS currency_code TEXT NOT NULL DEFAULT 'IDR';
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS exchange_rate NUMERIC(20,4) NOT NULL DEFAULT 1;
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS foreign_total NUMERIC(20,4) NOT NULL DEFAULT 0;
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS foreign_tax_amount NUMERIC(20,4) NOT NULL DEFAULT 0;
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS foreign_discount_amount NUMERIC(20,4) NOT NULL DEFAULT 0;
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS foreign_gift_voucher_amount NUMERIC(20,4) NOT NULL DEFAULT 0;
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS foreign_withholding_amount NUMERIC(20,4) NOT NULL DEFAULT 0;

UPDATE sales_invoices
   SET foreign_total = total,
       foreign_tax_amount = tax_amount,
       foreign_discount_amount = discount_amount,
       foreign_gift_voucher_amount = gift_voucher_amount
 WHERE currency_code = 'IDR';
