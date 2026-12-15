CREATE TABLE IF NOT EXISTS installment_follow_ups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  loan_id uuid NOT NULL,
  installment_id uuid NOT NULL,
  created_by_user_id uuid NOT NULL,
  contact_result text NOT NULL CHECK (contact_result IN ('NO_ANSWER', 'CONTACTED', 'PAYMENT_PROMISE', 'OTHER')),
  commitment_date date,
  notes text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((contact_result = 'PAYMENT_PROMISE' AND commitment_date IS NOT NULL)
    OR (contact_result <> 'PAYMENT_PROMISE' AND commitment_date IS NULL))
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'installment_follow_ups'::regclass
      AND conname = 'fk_installment_follow_ups_loan'
  ) THEN
    ALTER TABLE installment_follow_ups ADD CONSTRAINT fk_installment_follow_ups_loan
      FOREIGN KEY (company_id, loan_id) REFERENCES loans(company_id, id);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'installment_follow_ups'::regclass
      AND conname = 'fk_installment_follow_ups_installment'
  ) THEN
    ALTER TABLE installment_follow_ups ADD CONSTRAINT fk_installment_follow_ups_installment
      FOREIGN KEY (company_id, loan_id, installment_id)
      REFERENCES loan_installments(company_id, loan_id, id);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'installment_follow_ups'::regclass
      AND conname = 'fk_installment_follow_ups_user'
  ) THEN
    ALTER TABLE installment_follow_ups ADD CONSTRAINT fk_installment_follow_ups_user
      FOREIGN KEY (company_id, created_by_user_id) REFERENCES users(company_id, id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_installment_follow_ups_commitment
  ON installment_follow_ups (company_id, commitment_date, loan_id, installment_id)
  WHERE contact_result = 'PAYMENT_PROMISE';

CREATE INDEX IF NOT EXISTS idx_installment_follow_ups_latest
  ON installment_follow_ups (company_id, loan_id, installment_id, created_at DESC);
