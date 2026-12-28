-- F112: hubungkan master Barang ke master Merek (items.brand_id)
ALTER TABLE items ADD COLUMN IF NOT EXISTS brand_id UUID REFERENCES brands(id);
CREATE INDEX IF NOT EXISTS idx_items_brand ON items (brand_id);

-- Backfill tautan dari teks items.brand yang sudah cocok nama merek perusahaan
UPDATE items i
   SET brand_id = b.id
  FROM brands b
 WHERE i.brand_id IS NULL
   AND i.company_id = b.company_id
   AND btrim(i.brand) <> ''
   AND lower(btrim(i.brand)) = lower(b.name);
