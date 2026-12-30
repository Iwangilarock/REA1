-- F227: alamat lawan faktur pajak — diambil dari master kontak saat taxAddressSource = CUSTOMER
ALTER TABLE tax_invoices ADD COLUMN IF NOT EXISTS partner_address TEXT NOT NULL DEFAULT '';
