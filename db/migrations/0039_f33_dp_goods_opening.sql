-- F33: DP dengan barang + saldo awal uang muka
ALTER TABLE sales_down_payments ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'CASH';
ALTER TABLE purchase_down_payments ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'CASH';

CREATE TABLE IF NOT EXISTS down_payment_items (
  id              UUID PRIMARY KEY,
  company_id      UUID NOT NULL REFERENCES companies(id),
  kind            TEXT NOT NULL CHECK (kind IN ('SALES','PURCHASE')),
  down_payment_id UUID NOT NULL,
  item_id         UUID REFERENCES items(id),
  description     TEXT NOT NULL DEFAULT '',
  qty             NUMERIC(20,4) NOT NULL,
  unit_price      NUMERIC(20,4) NOT NULL,
  amount          NUMERIC(20,4) NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_down_payment_items_dp ON down_payment_items (company_id, kind, down_payment_id);
