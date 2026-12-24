CREATE TABLE IF NOT EXISTS boms (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  number      TEXT NOT NULL,
  item_id     UUID NOT NULL REFERENCES items(id),
  qty         NUMERIC(20,4) NOT NULL,
  is_active   BOOLEAN NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE IF NOT EXISTS bom_lines (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  bom_id      UUID NOT NULL REFERENCES boms(id) ON DELETE CASCADE,
  item_id     UUID NOT NULL REFERENCES items(id),
  qty         NUMERIC(20,4) NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS manufacturing_orders (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  number      TEXT NOT NULL,
  bom_id      UUID NOT NULL REFERENCES boms(id),
  item_id     UUID NOT NULL REFERENCES items(id),
  qty         NUMERIC(20,4) NOT NULL,
  date        DATE NOT NULL,
  status      TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','CONFIRMED','VOID')),
  memo        TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE IF NOT EXISTS work_orders (
  id              UUID PRIMARY KEY,
  company_id      UUID NOT NULL REFERENCES companies(id),
  number          TEXT NOT NULL,
  mo_id           UUID NOT NULL REFERENCES manufacturing_orders(id),
  item_id         UUID NOT NULL REFERENCES items(id),
  qty             NUMERIC(20,4) NOT NULL,
  date            DATE NOT NULL,
  status          TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CLOSED','VOID')),
  received_qty    NUMERIC(20,4) NOT NULL DEFAULT 0,
  variance_amount NUMERIC(20,4),
  closed_at       TIMESTAMPTZ,
  memo            TEXT NOT NULL DEFAULT '',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE IF NOT EXISTS material_issues (
  id           UUID PRIMARY KEY,
  company_id   UUID NOT NULL REFERENCES companies(id),
  number       TEXT NOT NULL,
  wo_id        UUID NOT NULL REFERENCES work_orders(id),
  warehouse_id UUID NOT NULL REFERENCES warehouses(id),
  date         DATE NOT NULL,
  total_cost   NUMERIC(20,4) NOT NULL DEFAULT 0,
  status       TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOID')),
  memo         TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE IF NOT EXISTS material_issue_lines (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  issue_id    UUID NOT NULL REFERENCES material_issues(id) ON DELETE CASCADE,
  item_id     UUID NOT NULL REFERENCES items(id),
  qty         NUMERIC(20,4) NOT NULL,
  unit_cost   NUMERIC(20,4) NOT NULL DEFAULT 0,
  amount      NUMERIC(20,4) NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS cost_allocations (
  id                UUID PRIMARY KEY,
  company_id        UUID NOT NULL REFERENCES companies(id),
  number            TEXT NOT NULL,
  wo_id             UUID NOT NULL REFERENCES work_orders(id),
  date              DATE NOT NULL,
  amount            NUMERIC(20,4) NOT NULL,
  credit_account_id UUID NOT NULL REFERENCES accounts(id),
  status            TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOID')),
  memo              TEXT NOT NULL DEFAULT '',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE IF NOT EXISTS finished_goods_receipts (
  id           UUID PRIMARY KEY,
  company_id   UUID NOT NULL REFERENCES companies(id),
  number       TEXT NOT NULL,
  wo_id        UUID NOT NULL REFERENCES work_orders(id),
  warehouse_id UUID NOT NULL REFERENCES warehouses(id),
  date         DATE NOT NULL,
  qty          NUMERIC(20,4) NOT NULL,
  unit_cost    NUMERIC(20,4) NOT NULL DEFAULT 0,
  amount       NUMERIC(20,4) NOT NULL DEFAULT 0,
  status       TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOID')),
  memo         TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE INDEX IF NOT EXISTS idx_boms_company ON boms(company_id);
CREATE INDEX IF NOT EXISTS idx_bom_lines_company ON bom_lines(company_id);
CREATE INDEX IF NOT EXISTS idx_manufacturing_orders_company ON manufacturing_orders(company_id);
CREATE INDEX IF NOT EXISTS idx_work_orders_company ON work_orders(company_id);
CREATE INDEX IF NOT EXISTS idx_material_issues_company ON material_issues(company_id);
CREATE INDEX IF NOT EXISTS idx_material_issue_lines_company ON material_issue_lines(company_id);
CREATE INDEX IF NOT EXISTS idx_cost_allocations_company ON cost_allocations(company_id);
CREATE INDEX IF NOT EXISTS idx_finished_goods_receipts_company ON finished_goods_receipts(company_id);
