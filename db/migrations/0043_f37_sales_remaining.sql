-- F37: sisa modul penjualan - kategori penjualan, gift voucher, target penjualan,
-- DP <-> Sales/Purchase Order, penerimaan penjualan (overpay, multi mata uang, bukti potong).

CREATE TABLE IF NOT EXISTS sales_categories (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  code        TEXT NOT NULL,
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  is_active   BOOLEAN NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, code)
);

CREATE TABLE IF NOT EXISTS gift_vouchers (
  id          UUID PRIMARY KEY,
  company_id  UUID NOT NULL REFERENCES companies(id),
  code        TEXT NOT NULL,
  name        TEXT NOT NULL,
  amount      NUMERIC(20,4) NOT NULL,
  issued_date DATE NOT NULL,
  expiry_date DATE,
  status      TEXT NOT NULL DEFAULT 'ACTIVE',
  invoice_id  UUID REFERENCES sales_invoices(id),
  memo        TEXT NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, code)
);

CREATE TABLE IF NOT EXISTS sales_targets (
  id             UUID PRIMARY KEY,
  company_id     UUID NOT NULL REFERENCES companies(id),
  period_from    DATE NOT NULL,
  period_to      DATE NOT NULL,
  salesperson_id UUID REFERENCES salespersons(id),
  amount         NUMERIC(20,4) NOT NULL,
  memo           TEXT NOT NULL DEFAULT '',
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS sales_category_id UUID REFERENCES sales_categories(id);
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS gift_voucher_amount NUMERIC(20,4) NOT NULL DEFAULT 0;

ALTER TABLE sales_receipts ADD COLUMN IF NOT EXISTS overpayment NUMERIC(20,4) NOT NULL DEFAULT 0;
ALTER TABLE sales_receipts ADD COLUMN IF NOT EXISTS withholding_amount NUMERIC(20,4) NOT NULL DEFAULT 0;
ALTER TABLE sales_receipts ADD COLUMN IF NOT EXISTS withholding_number TEXT NOT NULL DEFAULT '';
ALTER TABLE sales_receipts ADD COLUMN IF NOT EXISTS currency_code TEXT NOT NULL DEFAULT 'IDR';
ALTER TABLE sales_receipts ADD COLUMN IF NOT EXISTS exchange_rate NUMERIC(20,4) NOT NULL DEFAULT 1;
ALTER TABLE sales_receipts ADD COLUMN IF NOT EXISTS base_amount NUMERIC(20,4) NOT NULL DEFAULT 0;
ALTER TABLE sales_receipts ADD COLUMN IF NOT EXISTS base_withholding NUMERIC(20,4) NOT NULL DEFAULT 0;

-- DP <-> Sales Order / Purchase Order
ALTER TABLE sales_down_payments ADD COLUMN IF NOT EXISTS so_id UUID REFERENCES sales_orders(id);
ALTER TABLE purchase_down_payments ADD COLUMN IF NOT EXISTS po_id UUID REFERENCES purchase_orders(id);
