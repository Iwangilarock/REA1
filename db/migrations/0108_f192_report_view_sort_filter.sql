-- F192: sortir & filter baris pada view kolom laporan
ALTER TABLE report_views
  ADD COLUMN IF NOT EXISTS sort_column TEXT,
  ADD COLUMN IF NOT EXISTS sort_dir TEXT NOT NULL DEFAULT 'asc',
  ADD COLUMN IF NOT EXISTS filters JSONB NOT NULL DEFAULT '[]'::jsonb;
