-- F238: Pajak default per pelanggan/pemasok — faktur memakai pajak default kontak bila tidak ada taxId/taxAmount dan item tidak menentukan pajak.
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS default_tax_id UUID REFERENCES taxes(id);
CREATE INDEX IF NOT EXISTS idx_contacts_default_tax ON contacts(default_tax_id);
