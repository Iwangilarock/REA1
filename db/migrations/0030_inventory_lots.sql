-- F26: serial/batch tracking for inventory items

ALTER TABLE items ADD COLUMN IF NOT EXISTS track_serial BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE items ADD COLUMN IF NOT EXISTS track_batch BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE goods_receipt_lines ADD COLUMN IF NOT EXISTS batch_no TEXT NOT NULL DEFAULT '';
ALTER TABLE goods_receipt_lines ADD COLUMN IF NOT EXISTS expiry_date DATE;
ALTER TABLE goods_receipt_lines ADD COLUMN IF NOT EXISTS serials JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE TABLE IF NOT EXISTS item_lots (
  id           UUID PRIMARY KEY,
  company_id   UUID NOT NULL REFERENCES companies(id),
  item_id      UUID NOT NULL REFERENCES items(id),
  warehouse_id UUID NOT NULL REFERENCES warehouses(id),
  batch_no     TEXT NOT NULL DEFAULT '',
  serial_no    TEXT NOT NULL DEFAULT '',
  expiry_date  DATE,
  qty          NUMERIC(20,4) NOT NULL DEFAULT 0 CHECK (qty >= 0),
  unit_cost    NUMERIC(20,4) NOT NULL DEFAULT 0,
  status       TEXT NOT NULL DEFAULT 'AVAILABLE' CHECK (status IN ('AVAILABLE','ISSUED','VOID')),
  ref_type     TEXT NOT NULL DEFAULT '',
  ref_id       UUID,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS item_lots_serial_unique
  ON item_lots (company_id, item_id, serial_no) WHERE serial_no <> '';
CREATE INDEX IF NOT EXISTS item_lots_item_wh ON item_lots (company_id, item_id, warehouse_id, status);
CREATE INDEX IF NOT EXISTS item_lots_expiry ON item_lots (company_id, expiry_date) WHERE expiry_date IS NOT NULL;

CREATE TABLE IF NOT EXISTS item_lot_movements (
  id           UUID PRIMARY KEY,
  company_id   UUID NOT NULL REFERENCES companies(id),
  lot_id       UUID NOT NULL REFERENCES item_lots(id) ON DELETE CASCADE,
  item_id      UUID NOT NULL REFERENCES items(id),
  warehouse_id UUID NOT NULL REFERENCES warehouses(id),
  type         TEXT NOT NULL CHECK (type IN ('IN','OUT','TRANSFER_IN','TRANSFER_OUT','ADJUST')),
  qty          NUMERIC(20,4) NOT NULL,
  date         DATE NOT NULL,
  ref_type     TEXT NOT NULL DEFAULT '',
  ref_id       UUID,
  counterpart_lot_id UUID,
  memo         TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS item_lot_movements_lot ON item_lot_movements (company_id, lot_id, created_at);
CREATE INDEX IF NOT EXISTS item_lot_movements_ref ON item_lot_movements (company_id, ref_type, ref_id);
