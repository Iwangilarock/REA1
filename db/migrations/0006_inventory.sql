CREATE TABLE IF NOT EXISTS items (
  id            UUID PRIMARY KEY,
  company_id    UUID NOT NULL REFERENCES companies(id),
  code          TEXT NOT NULL,
  name          TEXT NOT NULL,
  unit          TEXT NOT NULL DEFAULT 'PCS',
  selling_price NUMERIC(20,4) NOT NULL DEFAULT 0,
  cost_method   TEXT NOT NULL DEFAULT 'AVG',
  is_active     BOOLEAN NOT NULL DEFAULT true,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, code)
);

CREATE TABLE IF NOT EXISTS warehouses (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  name        TEXT NOT NULL,
  is_active   BOOLEAN NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, name)
);

CREATE TABLE IF NOT EXISTS item_movements (
  id           UUID PRIMARY KEY,
  company_id   UUID NOT NULL REFERENCES companies(id),
  item_id      UUID NOT NULL REFERENCES items(id),
  warehouse_id UUID NOT NULL REFERENCES warehouses(id),
  type         TEXT NOT NULL CHECK (type IN ('IN','OUT','ADJUSTMENT')),
  date         DATE NOT NULL,
  qty          NUMERIC(20,4) NOT NULL CHECK (qty <> 0),
  unit_cost    NUMERIC(20,4) NOT NULL DEFAULT 0 CHECK (unit_cost >= 0),
  amount       NUMERIC(20,4) NOT NULL DEFAULT 0,
  ref_type     TEXT,
  ref_id       UUID,
  journal_id   UUID REFERENCES journals(id),
  memo         TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE purchase_order_lines ADD COLUMN IF NOT EXISTS item_id UUID REFERENCES items(id);
ALTER TABLE sales_order_lines ADD COLUMN IF NOT EXISTS item_id UUID REFERENCES items(id);

CREATE INDEX IF NOT EXISTS idx_items_company ON items(company_id);
CREATE INDEX IF NOT EXISTS idx_warehouses_company ON warehouses(company_id);
CREATE INDEX IF NOT EXISTS idx_item_movements_company ON item_movements(company_id);
CREATE INDEX IF NOT EXISTS idx_item_movements_item ON item_movements(item_id);
CREATE INDEX IF NOT EXISTS idx_item_movements_warehouse ON item_movements(warehouse_id);
