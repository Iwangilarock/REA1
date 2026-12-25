-- F50: Dashboard yang bisa diatur (urutan & pilihan widget per perusahaan)
ALTER TABLE company_settings
  ADD COLUMN IF NOT EXISTS dashboard_widgets JSONB NOT NULL DEFAULT '["cash","receivable","payable","month","stock","lowStock","topCustomers","recentJournals","upcomingEvents","chart","branchProfit"]'::jsonb;
