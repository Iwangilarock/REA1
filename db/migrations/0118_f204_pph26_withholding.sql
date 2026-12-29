-- F204: PPh 26 pada withholding pembayaran pembelian (non-residen)
ALTER TABLE pph_final_withholdings DROP CONSTRAINT IF EXISTS pph_final_withholdings_tax_kind_check;
ALTER TABLE pph_final_withholdings ADD CONSTRAINT pph_final_withholdings_tax_kind_check
  CHECK (tax_kind IN ('PPH_FINAL','PPH_4_2','PPH_15','PPH_22','PPH_24','PPH_26'));
