-- F176: RAB diskon, PPN, fee kontraktor, dan status persetujuan
ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS rab_discount_pct NUMERIC(6,3) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rab_tax_pct NUMERIC(6,3) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rab_fee_pct NUMERIC(6,3) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS rab_status TEXT NOT NULL DEFAULT 'DRAFT',
  ADD COLUMN IF NOT EXISTS rab_approved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS rab_approved_by UUID;

ALTER TABLE projects DROP CONSTRAINT IF EXISTS projects_rab_status_check;
ALTER TABLE projects
  ADD CONSTRAINT projects_rab_status_check
  CHECK (rab_status IN ('DRAFT','SUBMITTED','APPROVED','REJECTED'));
