CREATE TABLE IF NOT EXISTS payment_term_installments (
  id UUID PRIMARY KEY,
  payment_term_id UUID NOT NULL REFERENCES payment_terms(id) ON DELETE CASCADE,
  installment_no INTEGER NOT NULL CHECK (installment_no > 0),
  percent NUMERIC(9,4) NOT NULL CHECK (percent > 0 AND percent <= 100),
  days INTEGER NOT NULL CHECK (days >= 0),
  UNIQUE (payment_term_id, installment_no)
);
CREATE INDEX IF NOT EXISTS idx_payment_term_installments_term ON payment_term_installments(payment_term_id);
