CREATE TABLE IF NOT EXISTS fixed_assets (
  id                 UUID PRIMARY KEY,
  company_id         UUID NOT NULL REFERENCES companies(id),
  number             TEXT NOT NULL,
  name               TEXT NOT NULL,
  acquisition_date   DATE NOT NULL,
  cost               NUMERIC(20,4) NOT NULL,
  salvage_value      NUMERIC(20,4) NOT NULL DEFAULT 0,
  useful_life_months INT NOT NULL,
  method             TEXT NOT NULL CHECK (method IN ('SL','DDB','SYD')),
  asset_account_id   UUID NOT NULL REFERENCES accounts(id),
  accum_account_id   UUID NOT NULL REFERENCES accounts(id),
  depr_account_id    UUID NOT NULL REFERENCES accounts(id),
  journal_id         UUID REFERENCES journals(id),
  status             TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','DISPOSED','VOID')),
  months_depreciated INT NOT NULL DEFAULT 0,
  disposal_date      DATE,
  disposal_proceeds  NUMERIC(20,4),
  disposal_gain_loss NUMERIC(20,4),
  memo               TEXT NOT NULL DEFAULT '',
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE IF NOT EXISTS depreciation_runs (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  number      TEXT NOT NULL,
  date        DATE NOT NULL,
  status      TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOID')),
  journal_id  UUID REFERENCES journals(id),
  memo        TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE IF NOT EXISTS depreciation_run_lines (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  run_id      UUID NOT NULL REFERENCES depreciation_runs(id) ON DELETE CASCADE,
  asset_id    UUID NOT NULL REFERENCES fixed_assets(id),
  months      INT NOT NULL,
  amount      NUMERIC(20,4) NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_fixed_assets_company ON fixed_assets(company_id);
CREATE INDEX IF NOT EXISTS idx_depreciation_runs_company ON depreciation_runs(company_id);
CREATE INDEX IF NOT EXISTS idx_depreciation_run_lines_company ON depreciation_run_lines(company_id);
CREATE INDEX IF NOT EXISTS idx_depreciation_run_lines_asset ON depreciation_run_lines(asset_id);
