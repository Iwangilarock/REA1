-- F93: metode pengiriman pada faktur penjualan.
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS shipping_method_id UUID REFERENCES shipping_methods(id);
CREATE INDEX IF NOT EXISTS idx_sales_invoices_shipping_method ON sales_invoices (shipping_method_id);
