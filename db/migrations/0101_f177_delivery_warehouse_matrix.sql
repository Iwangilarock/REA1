-- F177: dimensi gudang pada baris pengiriman untuk matriks Penjualan (Barang x Gudang)
ALTER TABLE delivery_lines ADD COLUMN IF NOT EXISTS warehouse_id UUID NULL REFERENCES warehouses(id);

-- Backfill dari mutasi keluar DO yang sudah tercatat
UPDATE delivery_lines dl
   SET warehouse_id = m.warehouse_id
  FROM item_movements m, sales_order_lines sol
 WHERE dl.warehouse_id IS NULL
   AND sol.id = dl.so_line_id
   AND m.ref_type = 'DO'
   AND m.ref_id = dl.delivery_id
   AND m.company_id = dl.company_id
   AND m.item_id = sol.item_id
   AND m.type = 'OUT';

CREATE INDEX IF NOT EXISTS idx_delivery_lines_warehouse ON delivery_lines(warehouse_id);
