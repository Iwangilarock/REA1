-- F106: status pengiriman email faktur penjualan
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS emailed_at TIMESTAMPTZ;
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS emailed_to TEXT;
