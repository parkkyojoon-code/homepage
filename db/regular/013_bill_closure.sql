-- Keep every application, bill and idempotency key. Only an explicitly
-- closed, never-paid website application can release its active student slot.
ALTER TABLE regular27.registrations
  DROP CONSTRAINT registrations_state_check,
  ADD CONSTRAINT registrations_state_check CHECK (
    state IN ('waiting','reserved','confirmed') OR
    (state='closed' AND source='web' AND paid_amount IS NULL AND paid_on IS NULL)
  ),
  DROP CONSTRAINT registrations_student_key_key;
CREATE UNIQUE INDEX one_active_registration
  ON regular27.registrations(student_key) WHERE state <> 'closed';

CREATE TABLE regular27.bill_closures (
  request_key uuid PRIMARY KEY,
  registration_id uuid NOT NULL REFERENCES regular27.bills(registration_id),
  bill_id text NOT NULL CHECK (bill_id ~ '^8[0-9]{19}$'),
  checked_by text NOT NULL CHECK (length(btrim(checked_by)) BETWEEN 1 AND 60),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 240),
  requested_at timestamptz NOT NULL DEFAULT now(),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','closed','retry','blocked')),
  check_token uuid,
  lease_until timestamptz,
  finished_at timestamptz,
  CHECK ((check_token IS NULL)=(lease_until IS NULL)),
  CHECK ((state='queued')=(finished_at IS NULL)),
  CHECK (state='queued' OR check_token IS NULL)
);
CREATE UNIQUE INDEX one_bill_closure ON regular27.bill_closures(registration_id)
  WHERE state <> 'retry';
CREATE INDEX queued_bill_closures ON regular27.bill_closures(requested_at) WHERE state='queued';
CREATE INDEX bill_closure_history ON regular27.bill_closures(registration_id,requested_at DESC);
