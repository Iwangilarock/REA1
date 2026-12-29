-- F197: rekonsiliasi manual lintas modul
CREATE TABLE IF NOT EXISTS manual_reconciliations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  date DATE NOT NULL,
  module_a TEXT NOT NULL,
  ref_a TEXT NOT NULL,
  amount_a NUMERIC(20,4) NOT NULL DEFAULT 0,
  module_b TEXT NOT NULL,
  ref_b TEXT NOT NULL,
  amount_b NUMERIC(20,4) NOT NULL DEFAULT 0,
  difference NUMERIC(20,4) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'MATCHED' CHECK (status IN ('MATCHED','DIFFERENCE','VOID')),
  note TEXT NOT NULL DEFAULT '',
  created_by UUID NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_manual_reconciliations_company ON manual_reconciliations(company_id, date);
CREATE INDEX IF NOT EXISTS idx_manual_reconciliations_modules ON manual_reconciliations(company_id, module_a, module_b);
