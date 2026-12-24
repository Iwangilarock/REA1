-- Contractor / project (Blok 14 #9a)
ALTER TABLE projects ADD COLUMN IF NOT EXISTS is_contractor BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS warehouse_id UUID;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS contractor_account_id UUID;
ALTER TABLE projects ADD COLUMN IF NOT EXISTS contractor_status TEXT NOT NULL DEFAULT 'ACTIVE';

CREATE TABLE IF NOT EXISTS contractor_rab_groups (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  project_id  UUID NOT NULL REFERENCES projects(id),
  code        TEXT NOT NULL DEFAULT '',
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  sort_order  INT NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_contractor_rab_groups_company ON contractor_rab_groups(company_id);
CREATE INDEX IF NOT EXISTS idx_contractor_rab_groups_project ON contractor_rab_groups(project_id);

CREATE TABLE IF NOT EXISTS contractor_rab_items (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  project_id  UUID NOT NULL REFERENCES projects(id),
  group_id    UUID NULL REFERENCES contractor_rab_groups(id),
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  unit        TEXT NOT NULL DEFAULT '',
  volume      NUMERIC(20,4) NOT NULL DEFAULT 0,
  unit_cost   NUMERIC(20,4) NOT NULL DEFAULT 0,
  total_cost  NUMERIC(20,4) NOT NULL DEFAULT 0,
  unit_price  NUMERIC(20,4) NOT NULL DEFAULT 0,
  total_price NUMERIC(20,4) NOT NULL DEFAULT 0,
  billable    BOOLEAN NOT NULL DEFAULT true,
  billing_type TEXT NOT NULL DEFAULT 'JASA',
  third_party TEXT NOT NULL DEFAULT '',
  progress_pct NUMERIC(20,4) NOT NULL DEFAULT 0,
  progress_volume NUMERIC(20,4) NOT NULL DEFAULT 0,
  sort_order  INT NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_contractor_rab_items_company ON contractor_rab_items(company_id);
ALTER TABLE contractor_rab_items ADD COLUMN IF NOT EXISTS progress_volume NUMERIC(20,4) NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_contractor_rab_items_project ON contractor_rab_items(project_id);

CREATE TABLE IF NOT EXISTS contractor_allocations (
  id           UUID PRIMARY KEY,
  company_id   UUID NOT NULL REFERENCES companies(id),
  project_id   UUID NOT NULL REFERENCES projects(id),
  item_id      UUID NOT NULL,
  warehouse_id UUID NULL,
  qty          NUMERIC(20,4) NOT NULL,
  note         TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_contractor_allocations_company ON contractor_allocations(company_id);
CREATE INDEX IF NOT EXISTS idx_contractor_allocations_project ON contractor_allocations(project_id);

CREATE TABLE IF NOT EXISTS contractor_materials (
  id           UUID PRIMARY KEY,
  company_id   UUID NOT NULL REFERENCES companies(id),
  project_id   UUID NOT NULL REFERENCES projects(id),
  number       TEXT NOT NULL,
  date         DATE NOT NULL,
  type         TEXT NOT NULL CHECK (type IN ('USAGE','RETURN')),
  warehouse_id UUID NOT NULL,
  memo         TEXT NOT NULL DEFAULT '',
  total_cost   NUMERIC(20,4) NOT NULL DEFAULT 0,
  journal_id   UUID NULL,
  created_by   UUID NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_contractor_materials_company ON contractor_materials(company_id);
CREATE INDEX IF NOT EXISTS idx_contractor_materials_project ON contractor_materials(project_id);

CREATE TABLE IF NOT EXISTS contractor_material_lines (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  material_id UUID NOT NULL REFERENCES contractor_materials(id) ON DELETE CASCADE,
  item_id     UUID NOT NULL,
  rab_item_id UUID NULL,
  description TEXT NOT NULL DEFAULT '',
  qty         NUMERIC(20,4) NOT NULL,
  unit_cost   NUMERIC(20,4) NOT NULL,
  total_cost  NUMERIC(20,4) NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_contractor_material_lines_company ON contractor_material_lines(company_id);
CREATE INDEX IF NOT EXISTS idx_contractor_material_lines_material ON contractor_material_lines(material_id);

CREATE TABLE IF NOT EXISTS contractor_surveys (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  project_id  UUID NOT NULL REFERENCES projects(id),
  number      TEXT NOT NULL,
  date        DATE NOT NULL,
  surveyor    TEXT NOT NULL DEFAULT '',
  memo        TEXT NOT NULL DEFAULT '',
  created_by  UUID NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_contractor_surveys_company ON contractor_surveys(company_id);
CREATE INDEX IF NOT EXISTS idx_contractor_surveys_project ON contractor_surveys(project_id);

CREATE TABLE IF NOT EXISTS contractor_survey_lines (
  id              UUID PRIMARY KEY,
  company_id      UUID NOT NULL REFERENCES companies(id),
  survey_id       UUID NOT NULL REFERENCES contractor_surveys(id) ON DELETE CASCADE,
  rab_item_id    UUID NOT NULL,
  progress_pct   NUMERIC(20,4) NOT NULL,
  progress_volume NUMERIC(20,4) NOT NULL DEFAULT 0,
  note            TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_contractor_survey_lines_company ON contractor_survey_lines(company_id);
CREATE INDEX IF NOT EXISTS idx_contractor_survey_lines_survey ON contractor_survey_lines(survey_id);

CREATE TABLE IF NOT EXISTS contractor_closings (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  project_id  UUID NOT NULL REFERENCES projects(id),
  number      TEXT NOT NULL,
  date        DATE NOT NULL,
  memo        TEXT NOT NULL DEFAULT '',
  total_cost  NUMERIC(20,4) NOT NULL DEFAULT 0,
  journal_id  UUID NULL,
  created_by  UUID NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_contractor_closings_company ON contractor_closings(company_id);
CREATE INDEX IF NOT EXISTS idx_contractor_closings_project ON contractor_closings(project_id);

CREATE TABLE IF NOT EXISTS contractor_closing_lines (
  id           UUID PRIMARY KEY,
  company_id   UUID NOT NULL REFERENCES companies(id),
  closing_id   UUID NOT NULL REFERENCES contractor_closings(id) ON DELETE CASCADE,
  item_id      UUID NOT NULL,
  warehouse_id UUID NOT NULL,
  qty          NUMERIC(20,4) NOT NULL,
  unit_cost    NUMERIC(20,4) NOT NULL,
  total_cost   NUMERIC(20,4) NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_contractor_closing_lines_company ON contractor_closing_lines(company_id);
CREATE INDEX IF NOT EXISTS idx_contractor_closing_lines_closing ON contractor_closing_lines(closing_id);

-- Integrations (Blok 14 #9b)
CREATE TABLE IF NOT EXISTS favorite_transactions (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  user_id     UUID NOT NULL,
  name        TEXT NOT NULL,
  module      TEXT NOT NULL,
  payload     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_favorite_transactions_company ON favorite_transactions(company_id);

CREATE TABLE IF NOT EXISTS calendar_events (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  title       TEXT NOT NULL,
  date        DATE NOT NULL,
  start_time  TEXT NOT NULL DEFAULT '',
  end_time    TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  color       TEXT NOT NULL DEFAULT '',
  created_by  UUID NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_calendar_events_company ON calendar_events(company_id);

CREATE TABLE IF NOT EXISTS proforma_invoices (
  id              UUID PRIMARY KEY,
  company_id      UUID NOT NULL REFERENCES companies(id),
  number          TEXT NOT NULL,
  date            DATE NOT NULL,
  customer_name   TEXT NOT NULL,
  memo            TEXT NOT NULL DEFAULT '',
  total           NUMERIC(20,4) NOT NULL DEFAULT 0,
  status          TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CONVERTED','VOID')),
  sales_invoice_id UUID NULL,
  lines           JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_by      UUID NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_proforma_invoices_company ON proforma_invoices(company_id);

CREATE TABLE IF NOT EXISTS financial_categories (
  id             UUID PRIMARY KEY,
  company_id     UUID NOT NULL REFERENCES companies(id),
  code           TEXT NOT NULL,
  name           TEXT NOT NULL,
  classification TEXT NOT NULL CHECK (classification IN ('ASSET','LIABILITY','EQUITY','REVENUE','EXPENSE','OTHER')),
  sort_order     INT NOT NULL DEFAULT 0,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, code)
);
CREATE INDEX IF NOT EXISTS idx_financial_categories_company ON financial_categories(company_id);

ALTER TABLE accounts ADD COLUMN IF NOT EXISTS financial_category_id UUID;
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS psak118_enabled BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS user_2fa (
  user_id      UUID PRIMARY KEY,
  secret       TEXT NOT NULL,
  enabled      BOOLEAN NOT NULL DEFAULT false,
  backup_codes JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS addons (
  id           UUID PRIMARY KEY,
  company_id   UUID NOT NULL REFERENCES companies(id),
  code         TEXT NOT NULL,
  name         TEXT NOT NULL,
  enabled      BOOLEAN NOT NULL DEFAULT false,
  installed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, code)
);
CREATE INDEX IF NOT EXISTS idx_addons_company ON addons(company_id);

CREATE TABLE IF NOT EXISTS api_tokens (
  id           UUID PRIMARY KEY,
  company_id   UUID NOT NULL REFERENCES companies(id),
  name         TEXT NOT NULL,
  token_prefix TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  scopes       TEXT NOT NULL DEFAULT '*',
  is_active    BOOLEAN NOT NULL DEFAULT true,
  created_by   UUID NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ NULL
);
CREATE INDEX IF NOT EXISTS idx_api_tokens_company ON api_tokens(company_id);

CREATE TABLE IF NOT EXISTS ecommerce_orders (
  id            UUID PRIMARY KEY,
  company_id    UUID NOT NULL REFERENCES companies(id),
  external_id   TEXT NOT NULL,
  order_date    DATE NOT NULL,
  customer_name TEXT NOT NULL DEFAULT '',
  total         NUMERIC(20,4) NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'IMPORTED',
  sales_order_id UUID NULL,
  payload       JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ecommerce_orders_company ON ecommerce_orders(company_id);

CREATE TABLE IF NOT EXISTS bank_statement_lines (
  id                    UUID PRIMARY KEY,
  company_id            UUID NOT NULL REFERENCES companies(id),
  bank_account_id     UUID NOT NULL,
  date                  DATE NOT NULL,
  description           TEXT NOT NULL DEFAULT '',
  reference             TEXT NOT NULL DEFAULT '',
  amount                NUMERIC(20,4) NOT NULL,
  matched_transaction_id UUID NULL,
  status                TEXT NOT NULL DEFAULT 'UNMATCHED' CHECK (status IN ('UNMATCHED','MATCHED')),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_bank_statement_lines_company ON bank_statement_lines(company_id);

CREATE TABLE IF NOT EXISTS va_bills (
  id            UUID PRIMARY KEY,
  company_id    UUID NOT NULL REFERENCES companies(id),
  va_number     TEXT NOT NULL,
  customer_name TEXT NOT NULL DEFAULT '',
  description   TEXT NOT NULL DEFAULT '',
  amount        NUMERIC(20,4) NOT NULL,
  status        TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','PAID','EXPIRED')),
  paid_at       TIMESTAMPTZ NULL,
  payment_ref   TEXT NOT NULL DEFAULT '',
  journal_id    UUID NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_va_bills_company ON va_bills(company_id);

CREATE TABLE IF NOT EXISTS epayment_links (
  id           UUID PRIMARY KEY,
  company_id   UUID NOT NULL REFERENCES companies(id),
  token        TEXT NOT NULL UNIQUE,
  invoice_type TEXT NOT NULL DEFAULT 'SALES_INVOICE',
  invoice_id   UUID NULL,
  amount       NUMERIC(20,4) NOT NULL,
  description  TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','PAID','VOID')),
  paid_at      TIMESTAMPTZ NULL,
  journal_id   UUID NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_epayment_links_company ON epayment_links(company_id);
