-- F46: Master Pajak Lengkap — tambah jenis pajak PPh Final, PPh 15, PPh 22, PPh 24, PPh 4 ayat 2
DO $$
DECLARE cname TEXT;
BEGIN
  FOR cname IN
    SELECT con.conname
      FROM pg_constraint con
      JOIN pg_class rel ON rel.oid = con.conrelid
     WHERE rel.relname = 'taxes'
       AND con.contype = 'c'
       AND pg_get_constraintdef(con.oid) LIKE '%kind%'
  LOOP
    EXECUTE format('ALTER TABLE taxes DROP CONSTRAINT %I', cname);
  END LOOP;
END $$;

ALTER TABLE taxes ADD CONSTRAINT taxes_kind_check
  CHECK (kind IN ('PPN_OUT','PPN_IN','PPH21','PPH23','PPH_FINAL','PPH_15','PPH_22','PPH_24','PPH_4_2'));
