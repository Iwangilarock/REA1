-- F217: kurs pajak (KMK) terpisah dari kurs transaksi pada PPN Impor Valas
ALTER TABLE purchase_invoice_import_vats ADD COLUMN IF NOT EXISTS tax_exchange_rate NUMERIC(20, 4);
UPDATE purchase_invoice_import_vats SET tax_exchange_rate = exchange_rate WHERE tax_exchange_rate IS NULL;
ALTER TABLE purchase_invoice_import_vats ALTER COLUMN tax_exchange_rate SET NOT NULL;
