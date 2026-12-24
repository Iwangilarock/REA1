CREATE TABLE IF NOT EXISTS recurring_transactions (
  id             UUID PRIMARY KEY,
  company_id     UUID NOT NULL REFERENCES companies(id),
  name           TEXT NOT NULL,
  frequency      TEXT NOT NULL CHECK (frequency IN ('DAILY','WEEKLY','MONTHLY','QUARTERLY','YEARLY')),
  interval       INT NOT NULL DEFAULT 1 CHECK (interval >= 1),
  start_date     DATE NOT NULL,
  end_date       DATE NULL,
  next_date      DATE NOT NULL,
  last_run_date  DATE NULL,
  memo           TEXT NOT NULL DEFAULT '',
  lines          JSONB NOT NULL,
  is_active      BOOLEAN NOT NULL DEFAULT true,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS recurring_runs (
  id           UUID PRIMARY KEY,
  company_id   UUID NOT NULL REFERENCES companies(id),
  recurring_id UUID NOT NULL REFERENCES recurring_transactions(id),
  run_date     DATE NOT NULL,
  journal_id   UUID NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (recurring_id, run_date)
);

CREATE TABLE IF NOT EXISTS numbering_formats (
  id           UUID PRIMARY KEY,
  company_id   UUID NOT NULL REFERENCES companies(id),
  prefix       TEXT NOT NULL,
  name         TEXT NOT NULL DEFAULT '',
  pattern      TEXT NOT NULL,
  reset_period TEXT NOT NULL DEFAULT 'YEARLY' CHECK (reset_period IN ('NONE','YEARLY','MONTHLY')),
  is_active    BOOLEAN NOT NULL DEFAULT true,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, prefix)
);

CREATE TABLE IF NOT EXISTS numbering_counters (
  company_id   UUID NOT NULL,
  prefix       TEXT NOT NULL,
  period_key   TEXT NOT NULL,
  last_number  INTEGER NOT NULL DEFAULT 0,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, prefix, period_key)
);

CREATE INDEX IF NOT EXISTS idx_recurring_transactions_company ON recurring_transactions(company_id);
CREATE INDEX IF NOT EXISTS idx_recurring_runs_company ON recurring_runs(company_id);
CREATE INDEX IF NOT EXISTS idx_recurring_runs_recurring ON recurring_runs(recurring_id);
CREATE INDEX IF NOT EXISTS idx_numbering_formats_company ON numbering_formats(company_id);
CREATE INDEX IF NOT EXISTS idx_numbering_counters_company ON numbering_counters(company_id);
