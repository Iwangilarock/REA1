-- F96: optimize due-date preview for recurring templates.
CREATE INDEX IF NOT EXISTS idx_recurring_transactions_due
  ON recurring_transactions(company_id, is_active, next_date);