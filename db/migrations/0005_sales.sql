CREATE TABLE IF NOT EXISTS sales_orders (
  id            UUID PRIMARY KEY,
  company_id    UUID NOT NULL REFERENCES companies(id),
  number        TEXT NOT NULL,
  date          DATE NOT NULL,
  customer_name TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','CONFIRMED','CLOSED','VOID')),
  memo          TEXT NOT NULL DEFAULT '',
  total         NUMERIC(20,4) NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE IF NOT EXISTS sales_order_lines (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  so_id       UUID NOT NULL REFERENCES sales_orders(id) ON DELETE CASCADE,
  description TEXT NOT NULL DEFAULT '',
  qty         NUMERIC(20,4) NOT NULL,
  unit_price  NUMERIC(20,4) NOT NULL,
  amount      NUMERIC(20,4) NOT NULL
);

CREATE TABLE IF NOT EXISTS deliveries (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  number      TEXT NOT NULL,
  date        DATE NOT NULL,
  so_id       UUID NOT NULL REFERENCES sales_orders(id),
  status      TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOID')),
  journal_id  UUID NOT NULL REFERENCES journals(id),
  memo        TEXT NOT NULL DEFAULT '',
  total       NUMERIC(20,4) NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE IF NOT EXISTS delivery_lines (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  delivery_id UUID NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
  so_line_id  UUID NOT NULL REFERENCES sales_order_lines(id),
  description TEXT NOT NULL DEFAULT '',
  qty         NUMERIC(20,4) NOT NULL,
  unit_price  NUMERIC(20,4) NOT NULL,
  amount      NUMERIC(20,4) NOT NULL
);

CREATE TABLE IF NOT EXISTS sales_invoices (
  id            UUID PRIMARY KEY,
  company_id    UUID NOT NULL REFERENCES companies(id),
  number        TEXT NOT NULL,
  date          DATE NOT NULL,
  customer_name TEXT NOT NULL,
  so_id         UUID REFERENCES sales_orders(id),
  status        TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOID','PAID')),
  tax_amount    NUMERIC(20,4) NOT NULL DEFAULT 0,
  total         NUMERIC(20,4) NOT NULL DEFAULT 0,
  journal_id    UUID NOT NULL REFERENCES journals(id),
  memo          TEXT NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE IF NOT EXISTS sales_invoice_lines (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  invoice_id  UUID NOT NULL REFERENCES sales_invoices(id) ON DELETE CASCADE,
  description TEXT NOT NULL DEFAULT '',
  qty         NUMERIC(20,4) NOT NULL,
  unit_price  NUMERIC(20,4) NOT NULL,
  amount      NUMERIC(20,4) NOT NULL
);

CREATE TABLE IF NOT EXISTS sales_receipts (
  id              UUID PRIMARY KEY,
  company_id      UUID NOT NULL REFERENCES companies(id),
  number          TEXT NOT NULL,
  date            DATE NOT NULL,
  invoice_id      UUID NOT NULL REFERENCES sales_invoices(id),
  bank_account_id UUID NOT NULL REFERENCES bank_accounts(id),
  amount          NUMERIC(20,4) NOT NULL,
  journal_id      UUID NOT NULL REFERENCES journals(id),
  status          TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOID')),
  memo            TEXT NOT NULL DEFAULT '',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE INDEX IF NOT EXISTS idx_sales_orders_company ON sales_orders(company_id);
CREATE INDEX IF NOT EXISTS idx_deliveries_company ON deliveries(company_id);
CREATE INDEX IF NOT EXISTS idx_deliveries_so ON deliveries(so_id);
CREATE INDEX IF NOT EXISTS idx_sales_invoices_company ON sales_invoices(company_id);
CREATE INDEX IF NOT EXISTS idx_sales_invoices_so ON sales_invoices(so_id);
CREATE INDEX IF NOT EXISTS idx_sales_receipts_company ON sales_receipts(company_id);
CREATE INDEX IF NOT EXISTS idx_sales_receipts_invoice ON sales_receipts(invoice_id);
