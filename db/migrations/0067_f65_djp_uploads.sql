-- F65: upload otomatis e-Faktur / e-Bupot ke DJP (Coretax gateway)
CREATE TABLE IF NOT EXISTS djp_uploads (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  connector_id UUID NULL,
  doc_type TEXT NOT NULL CHECK (doc_type IN ('EFAKTUR', 'EBUPOT')),
  kind TEXT NOT NULL DEFAULT '',
  period TEXT NOT NULL,
  filename TEXT NOT NULL DEFAULT '',
  payload TEXT NOT NULL DEFAULT '',
  payload_hash TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'DRAFT',
  attempts INTEGER NOT NULL DEFAULT 0,
  djp_reference TEXT NOT NULL DEFAULT '',
  djp_message TEXT NOT NULL DEFAULT '',
  last_error TEXT NOT NULL DEFAULT '',
  response TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS djp_uploads_company_idx ON djp_uploads (company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS djp_uploads_dedupe_idx ON djp_uploads (company_id, doc_type, kind, period, status);
