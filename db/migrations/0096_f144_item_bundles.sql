-- F144: Barang Grup — komponen penyusun barang paket/bundling.
CREATE TABLE IF NOT EXISTS item_bundles (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL,
  item_id UUID NOT NULL,
  component_item_id UUID NOT NULL,
  qty NUMERIC(20,4) NOT NULL DEFAULT 1 CHECK (qty > 0),
  description TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, item_id, component_item_id)
);
CREATE INDEX IF NOT EXISTS idx_item_bundles_company ON item_bundles (company_id, item_id);
