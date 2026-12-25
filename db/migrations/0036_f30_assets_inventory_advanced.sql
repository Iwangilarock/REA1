-- F30: kategori aset tetap, perubahan aset, laporan persediaan lanjutan, stok minimum auto PRQ

CREATE TABLE IF NOT EXISTS asset_categories (
  id                 UUID PRIMARY KEY,
  company_id         UUID NOT NULL REFERENCES companies(id),
  name               TEXT NOT NULL,
  asset_type         TEXT NOT NULL DEFAULT 'TANGIBLE' CHECK (asset_type IN ('TANGIBLE','INTANGIBLE')),
  method             TEXT NOT NULL DEFAULT 'SL' CHECK (method IN ('SL','DDB','SYD')),
  useful_life_months INT NOT NULL CHECK (useful_life_months > 0),
  asset_account_id   UUID REFERENCES accounts(id),
  accum_account_id   UUID REFERENCES accounts(id),
  depr_account_id    UUID REFERENCES accounts(id),
  is_active          BOOLEAN NOT NULL DEFAULT true,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, name)
);

ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS category_id UUID REFERENCES asset_categories(id);

CREATE TABLE IF NOT EXISTS fixed_asset_adjustments (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  asset_id    UUID NOT NULL REFERENCES fixed_assets(id) ON DELETE CASCADE,
  date        DATE NOT NULL,
  amount      NUMERIC(20,4) NOT NULL,
  account_id  UUID NOT NULL REFERENCES accounts(id),
  journal_id  UUID REFERENCES journals(id),
  memo        TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE items ADD COLUMN IF NOT EXISTS reorder_qty NUMERIC(20,4) NOT NULL DEFAULT 0 CHECK (reorder_qty >= 0);
ALTER TABLE items ADD COLUMN IF NOT EXISTS preferred_supplier_id UUID REFERENCES contacts(id);

CREATE INDEX IF NOT EXISTS idx_asset_categories_company ON asset_categories(company_id);
CREATE INDEX IF NOT EXISTS idx_fixed_asset_adjustments_asset ON fixed_asset_adjustments(company_id, asset_id);
CREATE INDEX IF NOT EXISTS idx_item_lots_serial_lookup ON item_lots(company_id, status, item_id);
