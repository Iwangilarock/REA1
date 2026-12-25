-- F36: SmartLink E-Commerce real-time order webhook + sinkronisasi stok
ALTER TABLE ecommerce_orders ADD COLUMN IF NOT EXISTS channel TEXT NOT NULL DEFAULT '';
ALTER TABLE ecommerce_orders ADD COLUMN IF NOT EXISTS stock_deducted BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS ecommerce_stock_syncs (
  id            UUID PRIMARY KEY,
  company_id    UUID NOT NULL REFERENCES companies(id),
  channel       TEXT NOT NULL DEFAULT '',
  item_count    INT NOT NULL DEFAULT 0,
  total_qty     NUMERIC(20,4) NOT NULL DEFAULT 0,
  payload       JSONB NOT NULL DEFAULT '[]'::jsonb,
  memo          TEXT NOT NULL DEFAULT '',
  created_by    UUID,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ecom_stock_syncs_company ON ecommerce_stock_syncs (company_id, created_at DESC);
