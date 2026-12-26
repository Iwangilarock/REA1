-- F54: preferensi per modul lain di Pengaturan
ALTER TABLE company_settings
  ADD COLUMN IF NOT EXISTS default_warehouse_id UUID NULL REFERENCES warehouses(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS default_asset_life_months INTEGER NOT NULL DEFAULT 60,
  ADD COLUMN IF NOT EXISTS default_asset_method TEXT NOT NULL DEFAULT 'SL',
  ADD COLUMN IF NOT EXISTS default_pph21_rate NUMERIC(8,4) NOT NULL DEFAULT 5,
  ADD COLUMN IF NOT EXISTS default_pph26_rate NUMERIC(8,4) NOT NULL DEFAULT 20;
