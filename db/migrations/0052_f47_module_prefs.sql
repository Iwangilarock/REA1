-- F47: Preferensi per modul — akun default & catatan default penjualan/pembelian
ALTER TABLE company_settings
  ADD COLUMN IF NOT EXISTS default_sales_account TEXT NOT NULL DEFAULT '4100',
  ADD COLUMN IF NOT EXISTS default_purchase_account TEXT NOT NULL DEFAULT '1300',
  ADD COLUMN IF NOT EXISTS sales_invoice_memo TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS purchase_invoice_memo TEXT NOT NULL DEFAULT '';
