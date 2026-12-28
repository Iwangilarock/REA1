-- F111: hierarki (sub kategori) dan kategori default pada master kategori
ALTER TABLE master_categories
  ADD COLUMN IF NOT EXISTS parent_id UUID REFERENCES master_categories(id);
ALTER TABLE master_categories
  ADD COLUMN IF NOT EXISTS is_default BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_master_categories_parent ON master_categories(parent_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_master_categories_default
  ON master_categories(company_id, kind) WHERE is_default = true;
