-- F202: Nota Retur Pajak PPN (dokumen + penomoran + tautan ke retur penjualan/pembelian)
CREATE TABLE IF NOT EXISTS tax_return_notes (
  id               UUID PRIMARY KEY,
  company_id       UUID NOT NULL REFERENCES companies(id),
  number           TEXT NOT NULL,
  date             DATE NOT NULL,
  direction        TEXT NOT NULL CHECK (direction IN ('OUTPUT', 'INPUT')),
  return_type      TEXT NOT NULL CHECK (return_type IN ('SALES', 'PURCHASE')),
  return_id        UUID NOT NULL,
  invoice_id       UUID NOT NULL,
  invoice_number   TEXT NOT NULL DEFAULT '',
  counterpart_name TEXT NOT NULL DEFAULT '',
  counterpart_npwp TEXT NOT NULL DEFAULT '',
  dpp              NUMERIC(20,4) NOT NULL DEFAULT 0,
  ppn              NUMERIC(20,4) NOT NULL DEFAULT 0,
  status           TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED', 'VOID')),
  memo             TEXT NOT NULL DEFAULT '',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE INDEX IF NOT EXISTS idx_tax_return_notes_company ON tax_return_notes(company_id);
CREATE INDEX IF NOT EXISTS idx_tax_return_notes_return ON tax_return_notes(company_id, return_type, return_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_tax_return_notes_return_posted
  ON tax_return_notes(company_id, return_type, return_id) WHERE status = 'POSTED';
