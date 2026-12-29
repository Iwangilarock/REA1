-- F178: cabang pada gudang untuk dimensi cabang matriks Penjualan (Barang x Cabang)
ALTER TABLE warehouses ADD COLUMN IF NOT EXISTS branch_id UUID NULL REFERENCES branches(id);
CREATE INDEX IF NOT EXISTS idx_warehouses_branch ON warehouses(branch_id);
