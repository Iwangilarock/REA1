CREATE TABLE IF NOT EXISTS purchase_requisitions (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  number      TEXT NOT NULL,
  date        DATE NOT NULL,
  requestor   TEXT NOT NULL DEFAULT '',
  needed_date DATE,
  status      TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','CONFIRMED','PROCESSED','VOID')),
  po_id       UUID REFERENCES purchase_orders(id),
  total       NUMERIC(20,4) NOT NULL DEFAULT 0,
  memo        TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE IF NOT EXISTS purchase_requisition_lines (
  id            UUID PRIMARY KEY,
  company_id    UUID NOT NULL REFERENCES companies(id),
  requisition_id UUID NOT NULL REFERENCES purchase_requisitions(id) ON DELETE CASCADE,
  description   TEXT NOT NULL DEFAULT '',
  qty           NUMERIC(20,4) NOT NULL,
  unit_price    NUMERIC(20,4) NOT NULL DEFAULT 0,
  amount        NUMERIC(20,4) NOT NULL DEFAULT 0,
  item_id       UUID REFERENCES items(id)
);

CREATE INDEX IF NOT EXISTS idx_purchase_requisitions_company ON purchase_requisitions(company_id);
CREATE INDEX IF NOT EXISTS idx_purchase_requisition_lines_req ON purchase_requisition_lines(requisition_id);
