-- This migration does not modify registrations, receipts or Process 2 claims.
-- Read the two historical reservation sources through owner-only views. A
-- partial installation is allowed for setup, but cannot authorize invoicing.
CREATE PROCEDURE regular27.refresh_lms_claim_sources()
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $migration$
BEGIN
  IF to_regclass('daechion_orders.phone_claims') IS NOT NULL AND
     to_regclass('daechion_automation.identity_phone_claims') IS NOT NULL THEN
    CREATE OR REPLACE VIEW regular27.lms_claim_sources AS
      SELECT c.phone,'order'::text AS kind,to_jsonb(c)->>'order_id' AS ref,
        (to_jsonb(c)->>'created_at')::timestamptz AS held_since
        FROM daechion_orders.phone_claims c
      UNION ALL
      SELECT c.phone,'application',to_jsonb(c)->>'application_id',
        (to_jsonb(c)->>'created_at')::timestamptz
        FROM daechion_automation.identity_phone_claims c;
  ELSE
    CREATE OR REPLACE VIEW regular27.lms_claim_sources AS
      SELECT NULL::text AS phone,'missing'::text AS kind,NULL::text AS ref,NULL::timestamptz AS held_since;
  END IF;
END
$migration$;
REVOKE ALL ON PROCEDURE regular27.refresh_lms_claim_sources() FROM PUBLIC;
CALL regular27.refresh_lms_claim_sources();
CREATE VIEW regular27.lms_source_check AS
  SELECT EXISTS(SELECT FROM regular27.lms_claim_sources WHERE kind='missing') AS missing;
CREATE VIEW regular27.lms_legacy_holds WITH (security_barrier=true) AS
  SELECT r.id AS registration_id,c.kind,c.ref,c.held_since,
    CASE WHEN c.phone=s.student_phone THEN 'student' WHEN c.phone=s.guardian_phone THEN 'guardian' END AS contact
    FROM regular27.registrations r JOIN regular27.students s USING(student_key)
    JOIN regular27.lms_claim_sources c ON c.kind='missing' OR c.phone IN (s.student_phone,s.guardian_phone)
    WHERE r.state='waiting' OR (r.state='confirmed' AND EXISTS(
      SELECT 1 FROM regular27.lms_jobs j WHERE j.registration_id=r.id AND j.state NOT IN ('manual','done')));

-- Bind each read to the exact live inputs, including request replacements.
-- Store neither a second copy of the applicant's details nor a reusable
-- approval for an entire product. Epoch seconds avoid timezone dependencies.
CREATE INDEX lms_requests_by_registration ON regular27.requests(registration_id,request_key);
CREATE VIEW regular27.lms_inputs AS
  SELECT r.id AS registration_id,encode(sha256(convert_to(jsonb_build_array(
    r.student_key,r.source,r.class_id,r.mode,r.section,r.tuition,r.textbook_fee,r.web_quote,
    r.notice_phone,r.edit_version,r.checked_by,r.evidence,r.paid_amount,r.paid_on,extract(epoch FROM r.confirmed_at),
    s.name,s.student_phone,s.guardian_phone,s.preexisting,extract(epoch FROM r.created_at),
    (SELECT jsonb_agg(jsonb_build_array(a.request_key,a.source,a.fingerprint,extract(epoch FROM a.created_at)) ORDER BY a.request_key)
       FROM regular27.requests a WHERE a.registration_id=r.id)
  )::text,'UTF8')),'hex') AS binding
  FROM regular27.registrations r JOIN regular27.students s USING(student_key);

CREATE TABLE regular27.lms_bill_checks (
  registration_id uuid PRIMARY KEY REFERENCES regular27.registrations,
  binding text NOT NULL CHECK (binding ~ '^[0-9a-f]{64}$'),
  state text NOT NULL CHECK (state IN ('checking','ready','review')),
  issue text CHECK (issue IN ('tenant','course','lesson','catalog','legacy','quote')),
  issue_since timestamptz,
  checked_at timestamptz NOT NULL,
  next_try timestamptz NOT NULL,
  lease uuid,
  CHECK ((issue IS NULL)=(issue_since IS NULL)),
  CHECK (state='checking' OR (state='ready')=(issue IS NULL)),
  CHECK ((state='checking')=(lease IS NOT NULL))
);
-- The original terms stay valid if the website later hides or edits a
-- product. Check the live LMS against that pinned offer, not a new offer.
CREATE VIEW regular27.lms_bill_input WITH (security_barrier=true) AS
  SELECT r.id AS registration_id,i.binding,
    (SELECT min(a.fingerprint) FROM regular27.requests a
      WHERE a.registration_id=r.id AND a.source='web' HAVING count(*)=1) AS web_request,
    EXISTS(SELECT FROM regular27.lms_legacy_holds h WHERE h.registration_id=r.id) AS held,
    (r.web_quote->'section'=r.section AND r.section->'enabled'='true'::jsonb) IS TRUE AS offered
    FROM regular27.registrations r JOIN regular27.lms_inputs i ON i.registration_id=r.id
    WHERE r.source='web' AND r.state='waiting';
CREATE VIEW regular27.lms_bill_ready WITH (security_barrier=true) AS
  SELECT c.registration_id FROM regular27.lms_bill_checks c
  JOIN regular27.lms_bill_input i USING(registration_id,binding)
  WHERE c.state='ready' AND i.offered AND NOT i.held
    AND c.checked_at BETWEEN statement_timestamp()-interval '2 minutes' AND statement_timestamp();

-- A manual approval is per receipt and exact input. A stop persists through
-- edits. A resume is not permission to repeat an uncertain external write.
CREATE TABLE regular27.lms_actions (
  id uuid PRIMARY KEY,
  registration_id uuid NOT NULL REFERENCES regular27.registrations,
  binding text NOT NULL CHECK(binding ~ '^[0-9a-f]{64}$'),
  action text NOT NULL CHECK(action IN ('pause','resume')),
  checked_by text NOT NULL CHECK(length(btrim(checked_by)) BETWEEN 1 AND 40),
  acted_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX lms_actions_latest ON regular27.lms_actions (registration_id,acted_at DESC,id);
CREATE VIEW regular27.lms_guard WITH (security_barrier=true) AS
  SELECT r.id AS registration_id, i.binding, a.id AS last_action,
    CASE WHEN a.action='pause' THEN 'paused'
      WHEN a.action='resume' AND a.binding<>i.binding THEN 'stale'
      WHEN coalesce(a.acted_at,r.confirmed_at)<=statement_timestamp()-interval '24 hours' THEN 'stale' END AS reason,
    coalesce(a.acted_at,r.confirmed_at) AS event_at,
    (NOT j.creation_attempted AND j.student_id IS NULL
      AND NOT EXISTS(SELECT FROM regular27.lms_grants g WHERE g.registration_id=r.id
                     AND (g.state<>'pending' OR g.lesson_ids IS NOT NULL))
      AND (j.state IN ('pending','running') OR
        (j.state='review' AND j.issue IN ('auth','catalog','payment_read','lookup','busy','tenant','course','lesson')))) AS can_manage
    FROM regular27.registrations r JOIN regular27.lms_jobs j ON j.registration_id=r.id
    JOIN regular27.lms_inputs i ON i.registration_id=r.id
    LEFT JOIN LATERAL (SELECT id,binding,action,acted_at FROM regular27.lms_actions
      WHERE registration_id=r.id ORDER BY acted_at DESC,id LIMIT 1) a ON true
    WHERE r.source='onsite' AND r.state='confirmed' AND j.state NOT IN ('done','manual');
REVOKE ALL ON regular27.lms_claim_sources,regular27.lms_source_check,regular27.lms_legacy_holds,regular27.lms_inputs,
  regular27.lms_bill_checks,regular27.lms_bill_input,regular27.lms_bill_ready,
  regular27.lms_actions,regular27.lms_guard FROM PUBLIC;
