ALTER TABLE fixed_assets ADD COLUMN IF NOT EXISTS disposal_journal_id UUID REFERENCES journals(id);

UPDATE fixed_assets fa
   SET disposal_journal_id = j.id
  FROM journals j
 WHERE fa.disposal_date IS NOT NULL
   AND fa.disposal_journal_id IS NULL
   AND j.company_id = fa.company_id
   AND j.source = fa.number
   AND j.date = fa.disposal_date
   AND j.memo = 'Pelepasan aset tetap ' || fa.number;
