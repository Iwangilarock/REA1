CREATE TABLE IF NOT EXISTS taxes (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id),
  code       TEXT NOT NULL,
  name       TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('PPN_OUT','PPN_IN','PPH21','PPH23')),
  rate       NUMERIC(20,4) NOT NULL DEFAULT 0 CHECK (rate >= 0 AND rate <= 100),
  account_id UUID NOT NULL REFERENCES accounts(id),
  is_active  BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, code)
);

CREATE TABLE IF NOT EXISTS tax_invoice_serials (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id UUID NOT NULL REFERENCES companies(id),
  prefix     TEXT NOT NULL,
  year       INT NOT NULL,
  start_no   INT NOT NULL,
  end_no     INT NOT NULL,
  next_no    INT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, prefix, year),
  CHECK (start_no <= end_no),
  CHECK (next_no >= start_no)
);

CREATE TABLE IF NOT EXISTS tax_invoices (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       UUID NOT NULL REFERENCES companies(id),
  number           TEXT NOT NULL,
  date             DATE NOT NULL,
  tax_invoice_no   TEXT NOT NULL,
  direction        TEXT NOT NULL CHECK (direction IN ('OUT','IN')),
  partner_name     TEXT NOT NULL,
  dpp              NUMERIC(20,4) NOT NULL DEFAULT 0,
  ppn              NUMERIC(20,4) NOT NULL DEFAULT 0,
  description      TEXT NOT NULL DEFAULT '',
  sales_invoice_id UUID NULL,
  status           TEXT NOT NULL DEFAULT 'POSTED',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number),
  UNIQUE (company_id, tax_invoice_no)
);

CREATE TABLE IF NOT EXISTS employees (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id  UUID NOT NULL REFERENCES companies(id),
  name        TEXT NOT NULL,
  npwp        TEXT NOT NULL DEFAULT '',
  position    TEXT NOT NULL DEFAULT '',
  ptkp_status TEXT NOT NULL DEFAULT 'TK/0',
  base_salary NUMERIC(20,4) NOT NULL DEFAULT 0,
  allowance   NUMERIC(20,4) NOT NULL DEFAULT 0,
  is_active   BOOLEAN NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS payrolls (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id      UUID NOT NULL REFERENCES companies(id),
  number          TEXT NOT NULL,
  date            DATE NOT NULL,
  period          TEXT NOT NULL,
  employee_id     UUID NOT NULL REFERENCES employees(id),
  gross           NUMERIC(20,4) NOT NULL,
  pph21           NUMERIC(20,4) NOT NULL DEFAULT 0,
  net             NUMERIC(20,4) NOT NULL,
  bank_account_id UUID NOT NULL REFERENCES bank_accounts(id),
  journal_id      UUID NULL,
  status          TEXT NOT NULL DEFAULT 'POSTED',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE INDEX IF NOT EXISTS idx_taxes_company ON taxes(company_id);
CREATE INDEX IF NOT EXISTS idx_tax_invoice_serials_company ON tax_invoice_serials(company_id);
CREATE INDEX IF NOT EXISTS idx_tax_invoices_company ON tax_invoices(company_id);
CREATE INDEX IF NOT EXISTS idx_employees_company ON employees(company_id);
CREATE INDEX IF NOT EXISTS idx_payrolls_company ON payrolls(company_id);
