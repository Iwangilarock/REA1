ALTER TABLE company_settings
  ADD COLUMN IF NOT EXISTS date_format TEXT NOT NULL DEFAULT 'YYYY-MM-DD';
ALTER TABLE company_settings DROP CONSTRAINT IF EXISTS company_settings_date_format_check;
ALTER TABLE company_settings
  ADD CONSTRAINT company_settings_date_format_check CHECK (date_format IN ('YYYY-MM-DD','DD/MM/YYYY'));
