CREATE TABLE IF NOT EXISTS purchase_orders (
  id            UUID PRIMARY KEY,
  company_id    UUID NOT NULL REFERENCES companies(id),
  number        TEXT NOT NULL,
  date          DATE NOT NULL,
  supplier_name TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','CONFIRMED','CLOSED','VOID')),
  memo          TEXT NOT NULL DEFAULT '',
  total         NUMERIC(20,4) NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE IF NOT EXISTS purchase_order_lines (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  po_id       UUID NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  description TEXT NOT NULL DEFAULT '',
  qty         NUMERIC(20,4) NOT NULL,
  unit_price  NUMERIC(20,4) NOT NULL,
  amount      NUMERIC(20,4) NOT NULL
);

CREATE TABLE IF NOT EXISTS goods_receipts (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  number      TEXT NOT NULL,
  date        DATE NOT NULL,
  po_id       UUID NOT NULL REFERENCES purchase_orders(id),
  status      TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOID')),
  journal_id  UUID NOT NULL REFERENCES journals(id),
  memo        TEXT NOT NULL DEFAULT '',
  total       NUMERIC(20,4) NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE IF NOT EXISTS goods_receipt_lines (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  receipt_id  UUID NOT NULL REFERENCES goods_receipts(id) ON DELETE CASCADE,
  po_line_id  UUID NOT NULL REFERENCES purchase_order_lines(id),
  description TEXT NOT NULL DEFAULT '',
  qty         NUMERIC(20,4) NOT NULL,
  unit_price  NUMERIC(20,4) NOT NULL,
  amount      NUMERIC(20,4) NOT NULL
);

CREATE TABLE IF NOT EXISTS purchase_invoices (
  id            UUID PRIMARY KEY,
  company_id    UUID NOT NULL REFERENCES companies(id),
  number        TEXT NOT NULL,
  date          DATE NOT NULL,
  supplier_name TEXT NOT NULL,
  po_id         UUID REFERENCES purchase_orders(id),
  status        TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOID','PAID')),
  tax_amount    NUMERIC(20,4) NOT NULL DEFAULT 0,
  total         NUMERIC(20,4) NOT NULL DEFAULT 0,
  journal_id    UUID NOT NULL REFERENCES journals(id),
  memo          TEXT NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE TABLE IF NOT EXISTS purchase_invoice_lines (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  invoice_id  UUID NOT NULL REFERENCES purchase_invoices(id) ON DELETE CASCADE,
  description TEXT NOT NULL DEFAULT '',
  qty         NUMERIC(20,4) NOT NULL,
  unit_price  NUMERIC(20,4) NOT NULL,
  amount      NUMERIC(20,4) NOT NULL
);

CREATE TABLE IF NOT EXISTS purchase_payments (
  id              UUID PRIMARY KEY,
  company_id      UUID NOT NULL REFERENCES companies(id),
  number          TEXT NOT NULL,
  date            DATE NOT NULL,
  invoice_id      UUID NOT NULL REFERENCES purchase_invoices(id),
  bank_account_id UUID NOT NULL REFERENCES bank_accounts(id),
  amount          NUMERIC(20,4) NOT NULL,
  journal_id      UUID NOT NULL REFERENCES journals(id),
  status          TEXT NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','VOID')),
  memo            TEXT NOT NULL DEFAULT '',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, number)
);

CREATE INDEX IF NOT EXISTS idx_purchase_orders_company ON purchase_orders(company_id);
CREATE INDEX IF NOT EXISTS idx_goods_receipts_company ON goods_receipts(company_id);
CREATE INDEX IF NOT EXISTS idx_goods_receipts_po ON goods_receipts(po_id);
CREATE INDEX IF NOT EXISTS idx_purchase_invoices_company ON purchase_invoices(company_id);
CREATE INDEX IF NOT EXISTS idx_purchase_invoices_po ON purchase_invoices(po_id);
CREATE INDEX IF NOT EXISTS idx_purchase_payments_company ON purchase_payments(company_id);
CREATE INDEX IF NOT EXISTS idx_purchase_payments_invoice ON purchase_payments(invoice_id);
