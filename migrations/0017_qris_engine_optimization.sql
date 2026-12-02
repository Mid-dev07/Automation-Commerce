-- Optimize internal QRIS lifecycle:
-- 1. Recycle unique-code expected amounts once an order is PAID or FAILED/EXPIRED.
-- 2. Track raw receipt image SHA-256 hash to block re-uploaded duplicate screenshots.
-- 3. Speed up active QRIS expiry sweeps and UNMATCHED mutation reconciliation lookups.

ALTER TABLE qris_payments
  ADD COLUMN receipt_sha256 TEXT NOT NULL DEFAULT '';

CREATE UNIQUE INDEX IF NOT EXISTS qris_payments_receipt_sha256_uq
  ON qris_payments(receipt_sha256)
  WHERE receipt_sha256 <> '';

DROP INDEX IF EXISTS qris_payments_expected_amount_uq;

CREATE UNIQUE INDEX IF NOT EXISTS qris_payments_active_expected_amount_uq
  ON qris_payments(expected_amount)
  WHERE status NOT IN ('PAID', 'FAILED');

CREATE INDEX IF NOT EXISTS qris_payments_active_expiry_idx
  ON qris_payments(status, expires_at)
  WHERE status NOT IN ('PAID', 'FAILED');

CREATE INDEX IF NOT EXISTS payment_mutations_unmatched_amount_idx
  ON payment_mutations(extracted_amount, received_at DESC)
  WHERE match_status = 'UNMATCHED';
