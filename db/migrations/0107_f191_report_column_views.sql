-- F191: kustomisasi kolom laporan tersimpan (pilih + urutkan kolom ekspor CSV)
CREATE TABLE IF NOT EXISTS report_views (
  id         UUID PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  report     TEXT NOT NULL,
  name       TEXT NOT NULL,
  columns    JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, name)
);
CREATE INDEX IF NOT EXISTS idx_report_views_company_report ON report_views(company_id, report);
