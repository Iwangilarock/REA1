CREATE TABLE IF NOT EXISTS master_categories (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  kind        TEXT NOT NULL CHECK (kind IN ('CUSTOMER','SUPPLIER','ITEM','SALES')),
  name        TEXT NOT NULL,
  is_active   BOOLEAN NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, kind, name)
);

CREATE TABLE IF NOT EXISTS contacts (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  type        TEXT NOT NULL CHECK (type IN ('CUSTOMER','SUPPLIER','BOTH')),
  code        TEXT NOT NULL,
  name        TEXT NOT NULL,
  category_id UUID REFERENCES master_categories(id),
  npwp        TEXT NOT NULL DEFAULT '',
  email       TEXT NOT NULL DEFAULT '',
  phone       TEXT NOT NULL DEFAULT '',
  address     TEXT NOT NULL DEFAULT '',
  is_active   BOOLEAN NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, code)
);

CREATE TABLE IF NOT EXISTS expense_accruals (
  id                       UUID PRIMARY KEY,
  company_id               UUID NOT NULL REFERENCES companies(id),
  number                   TEXT NOT NULL,
  date                     DATE NOT NULL,
  due_date                 DATE,
  expense_account_id      UUID NOT NULL,
  payable_account_id      UUID NOT NULL,
  amount                   NUMERIC(20,4) NOT NULL,
  memo                     TEXT NOT NULL DEFAULT '',
  journal_id               UUID NOT NULL,
  status                   TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','SETTLED','VOID')),
  settle_date              DATE,
  settle_journal_id       UUID,
  settle_bank_account_id  UUID,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

ALTER TABLE items ADD COLUMN IF NOT EXISTS category_id UUID REFERENCES master_categories(id);
ALTER TABLE items ADD COLUMN IF NOT EXISTS brand TEXT NOT NULL DEFAULT '';

INSERT INTO accounts (id, company_id, code, name, type, normal)
SELECT gen_random_uuid(), c.id, '2160', 'Utang Beban', 'LIABILITY', 'CREDIT'
  FROM companies c
 WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.company_id = c.id AND a.code = '2160');

CREATE INDEX IF NOT EXISTS idx_master_categories_company ON master_categories(company_id);
CREATE INDEX IF NOT EXISTS idx_contacts_company ON contacts(company_id);
CREATE INDEX IF NOT EXISTS idx_expense_accruals_company ON expense_accruals(company_id);
