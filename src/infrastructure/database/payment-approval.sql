ALTER TABLE payments ADD COLUMN IF NOT EXISTS approved_at timestamptz;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS approved_by_user_id uuid;
ALTER TABLE payments ALTER COLUMN status SET DEFAULT 'PENDING';

ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_status_check;
ALTER TABLE payments ADD CONSTRAINT payments_status_check
  CHECK (status IN ('PENDING', 'CONFIRMED', 'VOIDED'));

ALTER TABLE payments DROP CONSTRAINT IF EXISTS chk_payments_void_data;
ALTER TABLE payments ADD CONSTRAINT chk_payments_void_data
  CHECK ((status IN ('PENDING', 'CONFIRMED') AND voided_at IS NULL AND voided_by_user_id IS NULL)
    OR (status = 'VOIDED' AND voided_at IS NOT NULL AND voided_by_user_id IS NOT NULL));

ALTER TABLE payments DROP CONSTRAINT IF EXISTS chk_payments_approval_data;
ALTER TABLE payments ADD CONSTRAINT chk_payments_approval_data
  CHECK ((approved_at IS NULL) = (approved_by_user_id IS NULL)
    AND (status <> 'PENDING' OR approved_at IS NULL));

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'payments'::regclass AND conname = 'fk_payments_approved_by'
  ) THEN
    ALTER TABLE payments ADD CONSTRAINT fk_payments_approved_by
      FOREIGN KEY (company_id, approved_by_user_id) REFERENCES users(company_id, id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_payments_company_pending
  ON payments (company_id, payment_date, id) WHERE status = 'PENDING';

DO $$
DECLARE
  payment_fk record;
BEGIN
  FOR payment_fk IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'payment_allocations'::regclass
      AND contype = 'f'
      AND pg_get_constraintdef(oid) LIKE '%payments%'
  LOOP
    EXECUTE format('ALTER TABLE payment_allocations DROP CONSTRAINT %I', payment_fk.conname);
  END LOOP;
END $$;

ALTER TABLE payments ALTER COLUMN id TYPE text USING id::text;
ALTER TABLE payment_allocations ALTER COLUMN payment_id TYPE text USING payment_id::text;

DO $$
BEGIN
  IF (SELECT relpersistence FROM pg_class WHERE oid = 'payments'::regclass) = 'p'
     AND (SELECT relpersistence FROM pg_class WHERE oid = 'payment_allocations'::regclass) = 'p'
     AND NOT EXISTS (
       SELECT 1 FROM pg_constraint
       WHERE conrelid = 'payment_allocations'::regclass
         AND conname = 'fk_payment_allocations_payment'
     ) THEN
    ALTER TABLE payment_allocations
      ADD CONSTRAINT fk_payment_allocations_payment
      FOREIGN KEY (payment_id) REFERENCES payments(id) ON UPDATE CASCADE;
  END IF;
END $$;