-- Paused and expired requests must not consume student lookups ahead of new
-- applicants. billing_guard also gates dispatch if a hold arrives mid-check.
CREATE OR REPLACE VIEW regular27.lms_bill_input WITH (security_barrier=true) AS
  SELECT r.id AS registration_id,g.binding,
    (SELECT min(a.fingerprint) FROM regular27.requests a
      WHERE a.registration_id=r.id AND a.source='web' HAVING count(*)=1) AS web_request,
    EXISTS(SELECT FROM regular27.lms_legacy_holds h WHERE h.registration_id=r.id) AS held,
    (r.web_quote->'section'=r.section AND r.section->'enabled'='true'::jsonb) IS TRUE AS offered
  FROM regular27.billing_guard g JOIN regular27.registrations r ON r.id=g.registration_id
  WHERE g.reason IS NULL;

-- Force a fresh, read-only identity check for every previously cached offer.
ALTER TABLE regular27.lms_bill_checks DROP CONSTRAINT lms_bill_checks_issue_check,
  ADD CONSTRAINT lms_bill_checks_issue_check
  CHECK (issue IN ('tenant','course','lesson','catalog','legacy','quote','identity','lookup'));
UPDATE regular27.lms_bill_checks SET checked_at=least(checked_at,now()-interval '3 minutes'),next_try=now()
  WHERE state='ready';

-- Operator-only. The fingerprint includes the exact observed job and grant
-- progress, while lms_actions.binding remains the original registration hash
-- used by the on-site 24h guard. Do not turn a lost write into a new request.
CREATE VIEW regular27.lms_resumable WITH (security_barrier=true) AS
  SELECT r.id AS registration_id, i.binding AS input_binding,
    encode(sha256(convert_to(jsonb_build_array(i.binding,j.student_id,j.state,j.issue,j.attempts,
      j.creation_attempted,j.tenant_id,j.manual_access,b.bill_id,b.phase,extract(epoch FROM b.paid_at),
      grants.progress,previous.id)::text,'UTF8')),'hex') AS binding,previous.id AS last_action
  FROM regular27.registrations r
  JOIN regular27.lms_inputs i ON i.registration_id=r.id
  JOIN regular27.lms_jobs j ON j.registration_id=r.id
  LEFT JOIN regular27.bills b ON b.registration_id=r.id
  LEFT JOIN regular27.lms_guard g ON g.registration_id=r.id
  LEFT JOIN LATERAL (
    SELECT id FROM regular27.lms_actions WHERE registration_id=r.id
      ORDER BY acted_at DESC,id LIMIT 1
  ) previous ON true
  CROSS JOIN LATERAL (
    SELECT jsonb_agg(jsonb_build_array(lecture_id,first_lesson_id,state,lesson_ids)
      ORDER BY lecture_id) AS progress,
      bool_and((state='pending' AND lesson_ids IS NULL) OR
        (j.student_id IS NOT NULL AND (state='done' OR (state='enrolled' AND first_lesson_id IS NULL)))) AS safe
    FROM regular27.lms_grants WHERE registration_id=r.id
  ) grants
  WHERE r.state='confirmed' AND (r.source='onsite' OR (b.phase='paid' AND b.paid_at IS NOT NULL))
    AND (j.student_id IS NOT NULL OR NOT j.creation_attempted)
    AND (grants.safe OR (j.manual_access AND grants.progress IS NULL))
    AND g.reason IS DISTINCT FROM 'paused'
    AND NOT EXISTS(SELECT FROM regular27.lms_legacy_holds h WHERE h.registration_id=r.id)
    AND ((j.state='review' AND j.issue IN ('identity','binding','lookup','catalog','auth','busy',
      'payment_read','course','tenant','lesson'))
      OR (g.reason='stale' AND j.student_id IS NOT NULL AND
        (j.state='pending' OR (j.state='running' AND j.lease_until<=statement_timestamp()))));
REVOKE ALL ON regular27.lms_resumable FROM PUBLIC;
