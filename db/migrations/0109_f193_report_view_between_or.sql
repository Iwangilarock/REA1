-- F193: filter rentang (between) & gabungan OR pada view laporan
ALTER TABLE report_views
  ADD COLUMN IF NOT EXISTS filters_match TEXT NOT NULL DEFAULT 'all';
