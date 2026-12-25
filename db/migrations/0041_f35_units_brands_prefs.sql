-- F35: master satuan & merek + preferensi perusahaan
CREATE TABLE IF NOT EXISTS units (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  code        TEXT NOT NULL,
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  is_active   BOOLEAN NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, code)
);
CREATE INDEX IF NOT EXISTS idx_units_company ON units (company_id);

CREATE TABLE IF NOT EXISTS brands (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  is_active   BOOLEAN NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, name)
);
CREATE INDEX IF NOT EXISTS idx_brands_company ON brands (company_id);

ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS default_unit TEXT NOT NULL DEFAULT 'PCS';
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS default_brand TEXT NOT NULL DEFAULT '';
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS default_payment_term_days INT NOT NULL DEFAULT 30;
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS negative_stock_allowed BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS quantity_decimals INT NOT NULL DEFAULT 4;
