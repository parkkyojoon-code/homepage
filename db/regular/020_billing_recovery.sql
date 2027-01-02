-- A conscious decision belongs to the original website application. Never
-- delete/rename its receipt or recycle its key when releasing an unpaid slot.
CREATE TABLE regular27.bill_actions (
  request_key uuid PRIMARY KEY,
  registration_id uuid NOT NULL REFERENCES regular27.registrations,
  action text NOT NULL CHECK (action IN ('pause','resume','cancel','reread','unissued','verify_destroyed')),
  binding text NOT NULL CHECK (binding ~ '^[0-9a-f]{64}$'),
  bill_id text CHECK (bill_id ~ '^8[0-9]{19}$'),
  checked_by text NOT NULL CHECK (length(btrim(checked_by)) BETWEEN 1 AND 60),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 240),
  acted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((action IN ('pause','resume','cancel'))=(bill_id IS NULL))
);
CREATE INDEX latest_bill_action ON regular27.bill_actions (registration_id,acted_at DESC,request_key);
CREATE VIEW regular27.billing_guard WITH (security_barrier=true) AS
  SELECT r.id AS registration_id,i.binding,a.request_key AS last_action,
    CASE WHEN a.action='pause' THEN 'paused'
      WHEN a.binding<>i.binding OR coalesce(a.acted_at,r.created_at)<=statement_timestamp()-interval '24 hours'
      THEN 'stale' END AS reason,
    coalesce(a.acted_at,r.created_at) AS event_at
  FROM regular27.registrations r JOIN regular27.lms_inputs i ON i.registration_id=r.id
  LEFT JOIN LATERAL (
    SELECT request_key,action,acted_at,binding FROM regular27.bill_actions WHERE registration_id=r.id
    ORDER BY acted_at DESC,request_key LIMIT 1
  ) a ON true
  WHERE r.source='web' AND r.state='waiting';

-- Existing billing workers already gate dispatch on this view. Keep its
-- column contract and grants, and require a fresh LMS check on resume.
CREATE OR REPLACE VIEW regular27.lms_bill_ready WITH (security_barrier=true) AS
  SELECT c.registration_id FROM regular27.lms_bill_checks c
  JOIN regular27.lms_bill_input i USING(registration_id,binding)
  JOIN regular27.billing_guard g USING(registration_id,binding)
  WHERE c.state='ready' AND i.offered AND NOT i.held AND g.reason IS NULL
    AND (g.last_action IS NULL OR c.checked_at>=g.event_at)
    AND c.checked_at BETWEEN statement_timestamp()-interval '2 minutes' AND statement_timestamp();

-- Before this migration we cannot prove whether a successful lookup was ever
-- observed. Keep those uncertain records ineligible for manual non-issue.
ALTER TABLE regular27.bills ADD COLUMN observed boolean NOT NULL DEFAULT true;
ALTER TABLE regular27.bills ALTER COLUMN observed SET DEFAULT false;
CREATE FUNCTION regular27.remember_bill_observation() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  NEW.observed := NEW.observed OR (TG_OP='UPDATE' AND OLD.observed)
    OR NEW.phase IN ('unmanaged','waiting','paid','review') OR NEW.sent_at IS NOT NULL;
  RETURN NEW;
END
$$;
CREATE TRIGGER remember_observation BEFORE INSERT OR UPDATE ON regular27.bills
  FOR EACH ROW EXECUTE FUNCTION regular27.remember_bill_observation();

-- Keep old blocked decisions final. Only a subsequent clean W (without
-- approval or refund evidence) may be checked again on explicit request.
ALTER TABLE regular27.bill_closures DROP CONSTRAINT bill_closures_state_check,
  ADD CONSTRAINT bill_closures_state_check
    CHECK (state IN ('queued','closed','retry','blocked','blocked_unpaid'));
REVOKE ALL ON regular27.bill_actions,regular27.billing_guard FROM PUBLIC;
