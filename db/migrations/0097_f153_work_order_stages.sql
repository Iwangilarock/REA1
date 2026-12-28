CREATE TABLE IF NOT EXISTS work_order_stages (
  id            UUID PRIMARY KEY,
  company_id    UUID NOT NULL REFERENCES companies(id),
  wo_id         UUID NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
  sequence      INTEGER NOT NULL,
  name          TEXT NOT NULL,
  process_type  TEXT NOT NULL DEFAULT 'INTERNAL' CHECK (process_type IN ('INTERNAL','SUBCON')),
  supplier_name TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','IN_PROGRESS','DONE','VOID')),
  start_date    DATE,
  end_date      DATE,
  cost          NUMERIC(20,4) NOT NULL DEFAULT 0,
  memo          TEXT NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_work_order_stages_company ON work_order_stages(company_id);
CREATE INDEX IF NOT EXISTS idx_work_order_stages_wo ON work_order_stages(wo_id);
