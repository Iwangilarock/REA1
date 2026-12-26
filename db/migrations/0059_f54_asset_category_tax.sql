-- F54: master pajak per aset tetap pada kategori aset
ALTER TABLE asset_categories
  ADD COLUMN IF NOT EXISTS tax_asset_group TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS tax_useful_life_months INTEGER NULL,
  ADD COLUMN IF NOT EXISTS tax_method TEXT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'asset_categories_tax_method_check'
       AND conrelid = 'asset_categories'::regclass
  ) THEN
    ALTER TABLE asset_categories
      ADD CONSTRAINT asset_categories_tax_method_check
      CHECK (tax_method IS NULL OR tax_method IN ('SL','DDB'));
  END IF;
END $$;
