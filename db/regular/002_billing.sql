-- Existing manually reserved bills have no trustworthy dispatch history.
-- The automated worker will never pick them up or reissue them.
ALTER TABLE regular27.bills
  ADD COLUMN phase text NOT NULL DEFAULT 'unmanaged'
    CHECK (phase IN ('unmanaged','sending','uncertain','waiting','review','paid')),
  ADD COLUMN reason text CHECK (reason IN ('quote','account','cancelled','destroyed',
    'amount','time','reference','read_failed','send_unknown')),
  ADD COLUMN sent_at timestamptz,
  ADD COLUMN checked_at timestamptz,
  ADD COLUMN next_check timestamptz,
  ADD COLUMN check_token uuid,
  ADD COLUMN read_failures integer NOT NULL DEFAULT 0 CHECK (read_failures >= 0),
  ADD CONSTRAINT managed_bill_id CHECK (phase='unmanaged' OR left(bill_id,1)='8'),
  ADD CONSTRAINT managed_payment CHECK (phase='unmanaged' OR (phase='paid')=(paid_at IS NOT NULL)),
  ADD CONSTRAINT payment_schedule CHECK ((phase IN ('sending','uncertain','waiting'))=(next_check IS NOT NULL)),
  ADD CONSTRAINT review_reason CHECK (phase<>'review' OR reason IS NOT NULL);

CREATE INDEX due_regular_payments ON regular27.bills(next_check,registration_id) WHERE next_check IS NOT NULL;
CREATE INDEX waiting_regular_web ON regular27.registrations(created_at,id)
  WHERE source='web' AND state='waiting';
CREATE INDEX recent_regular_payers ON regular27.registrations ((web_quote->>'payerPhone'),created_at)
  WHERE source='web';
