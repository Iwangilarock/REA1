ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS item_id UUID REFERENCES items(id);
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS warehouse_id UUID REFERENCES warehouses(id);
ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS qty NUMERIC(20,4);

CREATE INDEX IF NOT EXISTS idx_fixed_assets_item ON fixed_assets(item_id);
