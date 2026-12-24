ALTER TABLE items ADD COLUMN IF NOT EXISTS min_qty NUMERIC(20,4) NOT NULL DEFAULT 0 CHECK (min_qty >= 0);

CREATE TABLE IF NOT EXISTS item_transfers (
  id                UUID PRIMARY KEY,
  company_id        UUID NOT NULL REFERENCES companies(id),
  number            TEXT NOT NULL,
  date              DATE NOT NULL,
  item_id           UUID NOT NULL REFERENCES items(id),
  from_warehouse_id UUID NOT NULL REFERENCES warehouses(id),
  to_warehouse_id   UUID NOT NULL REFERENCES warehouses(id),
  qty               NUMERIC(20,4) NOT NULL CHECK (qty > 0),
  unit_cost         NUMERIC(20,4) NOT NULL DEFAULT 0,
  amount            NUMERIC(20,4) NOT NULL DEFAULT 0,
  status            TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOID')),
  memo              TEXT NOT NULL DEFAULT '',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE IF NOT EXISTS stock_opnames (
  id           UUID PRIMARY KEY,
  company_id   UUID NOT NULL REFERENCES companies(id),
  number       TEXT NOT NULL,
  date         DATE NOT NULL,
  warehouse_id UUID NOT NULL REFERENCES warehouses(id),
  status       TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','POSTED','VOID')),
  memo         TEXT NOT NULL DEFAULT '',
  journal_refs JSONB NOT NULL DEFAULT '[]',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE IF NOT EXISTS stock_opname_lines (
  id           UUID PRIMARY KEY,
  company_id   UUID NOT NULL REFERENCES companies(id),
  opname_id    UUID NOT NULL REFERENCES stock_opnames(id) ON DELETE CASCADE,
  item_id      UUID NOT NULL REFERENCES items(id),
  system_qty   NUMERIC(20,4) NOT NULL DEFAULT 0,
  counted_qty  NUMERIC(20,4),
  unit_cost    NUMERIC(20,4) NOT NULL DEFAULT 0,
  difference   NUMERIC(20,4) NOT NULL DEFAULT 0,
  amount       NUMERIC(20,4) NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_item_transfers_company ON item_transfers(company_id);
CREATE INDEX IF NOT EXISTS idx_stock_opnames_company ON stock_opnames(company_id);
CREATE INDEX IF NOT EXISTS idx_stock_opname_lines_opname ON stock_opname_lines(opname_id);
