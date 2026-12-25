-- F39: Pembelian sisa — Perintah Pembayaran, Transfer Pemasok, Klaim Pemasok,
-- dilunasi pihak ketiga, PPN impor valas.
CREATE TABLE IF NOT EXISTS payment_orders (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL,
  number TEXT NOT NULL,
  date DATE NOT NULL,
  supplier_name TEXT NOT NULL DEFAULT '',
  bank_account_id UUID,
  memo TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'OPEN',
  journal_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_payment_orders_company ON payment_orders (company_id, date DESC);

CREATE TABLE IF NOT EXISTS payment_order_lines (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL,
  payment_order_id UUID NOT NULL,
  purchase_invoice_id UUID NOT NULL,
  amount NUMERIC(20, 4) NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_payment_order_lines_order ON payment_order_lines (payment_order_id);

CREATE TABLE IF NOT EXISTS supplier_transfers (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL,
  number TEXT NOT NULL,
  date DATE NOT NULL,
  payment_order_id UUID,
  purchase_invoice_id UUID NOT NULL,
  bank_account_id UUID NOT NULL,
  amount NUMERIC(20, 4) NOT NULL DEFAULT 0,
  reference TEXT NOT NULL DEFAULT '',
  memo TEXT NOT NULL DEFAULT '',
  purchase_payment_id UUID,
  journal_id UUID,
  status TEXT NOT NULL DEFAULT 'POSTED',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_supplier_transfers_company ON supplier_transfers (company_id, date DESC);

CREATE TABLE IF NOT EXISTS supplier_claims (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL,
  number TEXT NOT NULL,
  date DATE NOT NULL,
  supplier_name TEXT NOT NULL DEFAULT '',
  purchase_invoice_id UUID,
  item_id UUID,
  description TEXT NOT NULL DEFAULT '',
  qty NUMERIC(20, 4) NOT NULL DEFAULT 0,
  amount NUMERIC(20, 4) NOT NULL DEFAULT 0,
  settlement TEXT NOT NULL DEFAULT 'AP_REDUCTION',
  memo TEXT NOT NULL DEFAULT '',
  journal_id UUID,
  status TEXT NOT NULL DEFAULT 'POSTED',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_supplier_claims_company ON supplier_claims (company_id, date DESC);

CREATE TABLE IF NOT EXISTS third_party_payments (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL,
  number TEXT NOT NULL,
  date DATE NOT NULL,
  purchase_invoice_id UUID NOT NULL,
  party_name TEXT NOT NULL DEFAULT '',
  amount NUMERIC(20, 4) NOT NULL DEFAULT 0,
  memo TEXT NOT NULL DEFAULT '',
  journal_id UUID,
  status TEXT NOT NULL DEFAULT 'POSTED',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_third_party_payments_company ON third_party_payments (company_id, date DESC);

CREATE TABLE IF NOT EXISTS purchase_invoice_import_vats (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL,
  number TEXT NOT NULL,
  date DATE NOT NULL,
  purchase_invoice_id UUID NOT NULL,
  currency_code TEXT NOT NULL DEFAULT 'USD',
  foreign_amount NUMERIC(20, 4) NOT NULL DEFAULT 0,
  exchange_rate NUMERIC(20, 4) NOT NULL DEFAULT 0,
  vat_rate NUMERIC(20, 4) NOT NULL DEFAULT 10,
  dpp NUMERIC(20, 4) NOT NULL DEFAULT 0,
  vat_amount NUMERIC(20, 4) NOT NULL DEFAULT 0,
  journal_id UUID,
  memo TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'POSTED',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_purchase_import_vats_company ON purchase_invoice_import_vats (company_id, date DESC);
