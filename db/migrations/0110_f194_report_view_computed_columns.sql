-- F194: kolom skrip terhitung (computed columns) pada view laporan
ALTER TABLE report_views
  ADD COLUMN IF NOT EXISTS computed_columns JSONB NOT NULL DEFAULT '[]'::jsonb;
