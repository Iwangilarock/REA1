-- F120: akun default per kategori barang (penjualan, pembelian, persediaan, HPP)
ALTER TABLE master_categories
  ADD COLUMN IF NOT EXISTS sales_account_id UUID REFERENCES accounts(id);
ALTER TABLE master_categories
  ADD COLUMN IF NOT EXISTS purchase_account_id UUID REFERENCES accounts(id);
ALTER TABLE master_categories
  ADD COLUMN IF NOT EXISTS inventory_account_id UUID REFERENCES accounts(id);
ALTER TABLE master_categories
  ADD COLUMN IF NOT EXISTS cogs_account_id UUID REFERENCES accounts(id);
