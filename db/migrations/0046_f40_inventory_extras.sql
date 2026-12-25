-- F40: Persediaan sisa — Pekerjaan Pesanan / Penyelesaian Pesanan (assembly),
-- Penambahan Bahan Baku, alert stok minimum.
CREATE TABLE IF NOT EXISTS order_works (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL,
  number TEXT NOT NULL,
  date DATE NOT NULL,
  sales_order_id UUID,
  item_id UUID NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  qty NUMERIC(20, 4) NOT NULL DEFAULT 0,
  warehouse_id UUID NOT NULL,
  status TEXT NOT NULL DEFAULT 'OPEN',
  journal_id UUID,
  memo TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_order_works_company ON order_works (company_id, date DESC);

CREATE TABLE IF NOT EXISTS order_work_lines (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL,
  order_work_id UUID NOT NULL,
  item_id UUID NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  qty NUMERIC(20, 4) NOT NULL DEFAULT 0,
  unit_cost NUMERIC(20, 4) NOT NULL DEFAULT 0,
  amount NUMERIC(20, 4) NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_order_work_lines_work ON order_work_lines (order_work_id);
ALTER TABLE order_work_lines ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();
