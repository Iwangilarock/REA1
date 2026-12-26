-- F68: Master Karyawan lengkap & Komponen Gaji.
ALTER TABLE employees
  ADD COLUMN IF NOT EXISTS address TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS id_number TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS employment_status TEXT NOT NULL DEFAULT 'PERMANENT',
  ADD COLUMN IF NOT EXISTS is_salesperson BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS login_enabled BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS bank_name TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS bank_account_number TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS bank_account_name TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS salary_components (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'EARNING',
  account_id UUID NULL REFERENCES accounts(id),
  is_taxable BOOLEAN NOT NULL DEFAULT true,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, code)
);

CREATE TABLE IF NOT EXISTS payroll_components (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id),
  payroll_id UUID NOT NULL REFERENCES payrolls(id),
  component_id UUID NULL REFERENCES salary_components(id),
  code TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  amount NUMERIC(20,4) NOT NULL DEFAULT 0,
  account_id UUID NULL REFERENCES accounts(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_payroll_components_payroll ON payroll_components(payroll_id);
