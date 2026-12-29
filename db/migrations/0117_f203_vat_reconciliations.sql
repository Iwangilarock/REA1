-- F203: Rekonsiliasi PPN Lebih/Kurang Bayar + jurnal koreksi otomatis per masa pajak
CREATE TABLE IF NOT EXISTS vat_reconciliations (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  period TEXT NOT NULL CHECK (period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  type TEXT NOT NULL CHECK (type IN ('KURANG_BAYAR', 'LEBIH_BAYAR')),
  output NUMERIC(20,4) NOT NULL DEFAULT 0,
  input NUMERIC(20,4) NOT NULL DEFAULT 0,
  prior_credit NUMERIC(20,4) NOT NULL DEFAULT 0,
  payable NUMERIC(20,4) NOT NULL,
  journal_id UUID NOT NULL REFERENCES journals(id),
  void_journal_id UUID NULL REFERENCES journals(id),
  memo TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED', 'VOID')),
  created_by UUID NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_vat_reconciliations_company ON vat_reconciliations(company_id, period);
CREATE UNIQUE INDEX IF NOT EXISTS uq_vat_reconciliations_period_posted
  ON vat_reconciliations(company_id, period) WHERE status = 'POSTED';
