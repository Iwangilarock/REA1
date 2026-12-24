-- F24: kontak master (contacts) dipakai dokumen penjualan/pembelian
ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS contact_id UUID REFERENCES contacts(id);
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS contact_id UUID REFERENCES contacts(id);
ALTER TABLE purchase_orders ADD COLUMN IF NOT EXISTS contact_id UUID REFERENCES contacts(id);
ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS contact_id UUID REFERENCES contacts(id);
