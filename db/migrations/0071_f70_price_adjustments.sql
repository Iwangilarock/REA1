-- F70: Penyesuaian Harga/Diskon per Kategori Penjualan.
-- Mempengaruhi harga jual & diskon baris faktur penjualan yang memakai kategori penjualan tersebut.
-- Tidak menghasilkan jurnal (dokumen harga, bukan transaksi nilai).
CREATE TABLE IF NOT EXISTS price_adjustments (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id),
  number TEXT NOT NULL,
  date DATE NOT NULL,
  sales_category_id UUID NOT NULL REFERENCES sales_categories(id),
  memo TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE IF NOT EXISTS price_adjustment_lines (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id),
  adjustment_id UUID NOT NULL REFERENCES price_adjustments(id) ON DELETE CASCADE,
  item_id UUID NOT NULL REFERENCES items(id),
  new_price NUMERIC(20,4),
  discount_percent NUMERIC(20,4) NOT NULL DEFAULT 0,
  UNIQUE (adjustment_id, item_id)
);

CREATE INDEX IF NOT EXISTS idx_price_adjustments_company_category
  ON price_adjustments (company_id, sales_category_id, date);
CREATE INDEX IF NOT EXISTS idx_price_adjustment_lines_company_item
  ON price_adjustment_lines (company_id, item_id);
