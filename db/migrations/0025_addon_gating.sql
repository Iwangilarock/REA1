-- Seed semua add-on built-in aktif untuk perusahaan yang sudah ada.
-- Baris yang sudah ada (mis. sengaja dinonaktifkan user) tidak ditimpa.
INSERT INTO addons (id, company_id, code, name, enabled)
SELECT gen_random_uuid(), c.id, v.code, v.name, true
FROM companies c
CROSS JOIN (VALUES
  ('contractor', 'Proyek Kontraktor'),
  ('smartlink-ecommerce', 'SmartLink E-Commerce'),
  ('smartlink-ebanking', 'SmartLink e-Banking'),
  ('smartlink-va', 'SmartLink Virtual Account'),
  ('smartlink-epayment', 'SmartLink e-Payment'),
  ('smartlink-tax', 'SmartLink Tax / e-Faktur'),
  ('psak118', 'PSAK 118'),
  ('two-factor', 'Autentikasi 2 Faktor')
) AS v(code, name)
ON CONFLICT (company_id, code) DO NOTHING;
