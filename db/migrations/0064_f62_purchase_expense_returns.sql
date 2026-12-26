-- F62: faktur pembelian biaya/jasa (akun beban per baris) + retur pembelian biaya/jasa
ALTER TABLE purchase_invoices
  ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'INVENTORY';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'purchase_invoices_kind_check'
       AND conrelid = 'purchase_invoices'::regclass
  ) THEN
    ALTER TABLE purchase_invoices
      ADD CONSTRAINT purchase_invoices_kind_check
      CHECK (kind IN ('INVENTORY','EXPENSE','MIXED'));
  END IF;
END $$;

ALTER TABLE purchase_invoice_lines
  ADD COLUMN IF NOT EXISTS account_id UUID REFERENCES accounts(id);

ALTER TABLE purchase_return_lines
  ADD COLUMN IF NOT EXISTS account_id UUID REFERENCES accounts(id);

ALTER TABLE purchase_return_exchange_lines
  ADD COLUMN IF NOT EXISTS account_id UUID REFERENCES accounts(id);
