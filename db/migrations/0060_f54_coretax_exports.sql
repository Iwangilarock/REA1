-- F54: arsip XML Coretax (BPPUXML/BPNRXML/BP21/BP26) + ePPh 23/26
CREATE TABLE IF NOT EXISTS coretax_exports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id),
  kind TEXT NOT NULL CHECK (kind IN ('BP21','BP26','BPPU','BPNR')),
  month TEXT NOT NULL CHECK (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  filename TEXT NOT NULL,
  xml TEXT NOT NULL,
  record_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'GENERATED' CHECK (status IN ('GENERATED','IMPORTED')),
  uploaded_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_coretax_exports_company ON coretax_exports(company_id, kind, month);
