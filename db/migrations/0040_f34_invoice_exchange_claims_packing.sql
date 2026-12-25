-- F34: tukar faktur, klaim pelanggan, pengepakan barang
CREATE TABLE IF NOT EXISTS invoice_exchanges (
  id                  UUID PRIMARY KEY,
  company_id          UUID NOT NULL REFERENCES companies(id),
  number              TEXT NOT NULL,
  date                DATE NOT NULL,
  sales_invoice_id    UUID NOT NULL REFERENCES sales_invoices(id),
  purchase_invoice_id UUID NOT NULL REFERENCES purchase_invoices(id),
  amount              NUMERIC(20,4) NOT NULL CHECK (amount > 0),
  memo                TEXT NOT NULL DEFAULT '',
  journal_id          UUID REFERENCES journals(id),
  status              TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOID')),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);
CREATE INDEX IF NOT EXISTS idx_invoice_exchanges_company ON invoice_exchanges (company_id);

CREATE TABLE IF NOT EXISTS customer_claims (
  id               UUID PRIMARY KEY,
  company_id       UUID NOT NULL REFERENCES companies(id),
  number           TEXT NOT NULL,
  date             DATE NOT NULL,
  customer_name    TEXT NOT NULL,
  sales_invoice_id UUID REFERENCES sales_invoices(id),
  item_id          UUID REFERENCES items(id),
  description      TEXT NOT NULL DEFAULT '',
  qty              NUMERIC(20,4) NOT NULL DEFAULT 0,
  amount           NUMERIC(20,4) NOT NULL CHECK (amount > 0),
  settlement       TEXT NOT NULL DEFAULT 'CREDIT_NOTE' CHECK (settlement IN ('CREDIT_NOTE','CASH')),
  memo             TEXT NOT NULL DEFAULT '',
  journal_id       UUID REFERENCES journals(id),
  status           TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOID')),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);
CREATE INDEX IF NOT EXISTS idx_customer_claims_company ON customer_claims (company_id);

CREATE TABLE IF NOT EXISTS packings (
  id               UUID PRIMARY KEY,
  company_id       UUID NOT NULL REFERENCES companies(id),
  number           TEXT NOT NULL,
  date             DATE NOT NULL,
  customer_name    TEXT NOT NULL,
  sales_invoice_id UUID REFERENCES sales_invoices(id),
  address          TEXT NOT NULL DEFAULT '',
  courier          TEXT NOT NULL DEFAULT '',
  tracking_no      TEXT NOT NULL DEFAULT '',
  memo             TEXT NOT NULL DEFAULT '',
  status           TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','POSTED','VOID')),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);
CREATE INDEX IF NOT EXISTS idx_packings_company ON packings (company_id);

CREATE TABLE IF NOT EXISTS packing_lines (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  packing_id  UUID NOT NULL REFERENCES packings(id),
  item_id     UUID REFERENCES items(id),
  description TEXT NOT NULL DEFAULT '',
  qty         NUMERIC(20,4) NOT NULL CHECK (qty > 0),
  note        TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_packing_lines_packing ON packing_lines (company_id, packing_id);
