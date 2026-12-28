-- F115: master FOB + kolom FOB pada faktur penjualan & pembelian
CREATE TABLE IF NOT EXISTS fob_terms (
  id UUID PRIMARY KEY,
  company_id UUID NOT NULL REFERENCES companies(id),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (company_id, code)
);

-- Default dua FOB untuk perusahaan yang sudah ada: FOB Destination & FOB Shipping Point.
INSERT INTO fob_terms (id, company_id, code, name, description)
SELECT gen_random_uuid(), c.id, v.code, v.name, v.description
  FROM companies c
 CROSS JOIN (VALUES
   ('FOB_DESTINATION', 'FOB Destination', 'Penjual menanggung ongkos kirim sampai lokasi pembeli.'),
   ('FOB_SHIPPING_POINT', 'FOB Shipping Point', 'Ongkos kirim ditanggung pembeli sejak titik pengiriman.')
 ) AS v(code, name, description)
 WHERE NOT EXISTS (
   SELECT 1 FROM fob_terms f WHERE f.company_id = c.id AND f.code = v.code
 );

ALTER TABLE sales_orders ADD COLUMN IF NOT EXISTS fob_term_id UUID REFERENCES fob_terms(id);
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS fob_term_id UUID REFERENCES fob_terms(id);
ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS fob_term_id UUID REFERENCES fob_terms(id);
ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS fob TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_fob_terms_company ON fob_terms(company_id);
CREATE INDEX IF NOT EXISTS idx_sales_orders_fob_term ON sales_orders(fob_term_id);
CREATE INDEX IF NOT EXISTS idx_sales_invoices_fob_term ON sales_invoices(fob_term_id);
CREATE INDEX IF NOT EXISTS idx_purchase_invoices_fob_term ON purchase_invoices(fob_term_id);
