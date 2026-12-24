ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS location TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS asset_movements (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  asset_id    UUID NOT NULL REFERENCES fixed_assets(id) ON DELETE CASCADE,
  date        DATE NOT NULL,
  from_location TEXT NOT NULL DEFAULT '',
  to_location   TEXT NOT NULL,
  memo        TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_asset_movements_company ON asset_movements(company_id);
