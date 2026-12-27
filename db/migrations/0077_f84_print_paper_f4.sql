-- F84: izinkan kertas F4 (215mm x 330mm) pada desain cetakan
ALTER TABLE print_templates DROP CONSTRAINT IF EXISTS print_templates_paper_size_check;
ALTER TABLE print_templates ADD CONSTRAINT print_templates_paper_size_check
  CHECK (paper_size IN ('A4','A5','LETTER','F4'));
