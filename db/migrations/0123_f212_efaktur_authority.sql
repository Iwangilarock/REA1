-- F212: Pihak Berwenang e-Faktur (Penandatangan & Pembuat Faktur) + status pengajuan Coretax per faktur pajak.
CREATE TABLE IF NOT EXISTS efaktur_authorities (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  UUID NOT NULL REFERENCES companies(id),
  role        TEXT NOT NULL CHECK (role IN ('SIGNER', 'CREATOR')),
  name        TEXT NOT NULL,
  id_type     TEXT NOT NULL DEFAULT 'NPWP' CHECK (id_type IN ('NPWP', 'NIK')),
  id_number   TEXT NOT NULL,
  position    TEXT NOT NULL DEFAULT '',
  is_active   BOOLEAN NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS efaktur_authorities_company_idx ON efaktur_authorities (company_id, role);

ALTER TABLE tax_invoices ADD COLUMN IF NOT EXISTS coretax_status TEXT NOT NULL DEFAULT 'DRAFT';
ALTER TABLE tax_invoices ADD COLUMN IF NOT EXISTS coretax_reference TEXT NOT NULL DEFAULT '';
ALTER TABLE tax_invoices ADD COLUMN IF NOT EXISTS coretax_message TEXT NOT NULL DEFAULT '';
ALTER TABLE tax_invoices ADD COLUMN IF NOT EXISTS coretax_submitted_at TIMESTAMPTZ;
