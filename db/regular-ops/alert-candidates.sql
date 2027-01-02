-- Install after 015. The sender sees only currently actionable rows. Keep
-- links, Discord IDs, contents of quotes, payer numbers and receipts private.
-- Keep the same alert contract on 016 and 019. A hold overrides a generic
-- delay only while it is actionable, with a stable clock across polling.
DO $holds$
BEGIN
  IF to_regclass('regular27.welcome_recovery') IS NOT NULL THEN
    CREATE OR REPLACE VIEW regular27.guide_status AS
      SELECT registration_id,state FROM regular27.welcome_recovery;
  ELSE
    CREATE OR REPLACE VIEW regular27.guide_status AS
      SELECT NULL::uuid AS registration_id,NULL::text AS state WHERE false;
  END IF;
  IF to_regclass('regular27.billing_guard') IS NOT NULL THEN
    CREATE OR REPLACE VIEW regular27.invoice_holds AS
      SELECT registration_id,reason,
        CASE WHEN reason='stale' AND event_at<=now()-interval '24 hours'
          THEN event_at+interval '24 hours' ELSE event_at END AS since
        FROM regular27.billing_guard WHERE reason IS NOT NULL;
  ELSE
    CREATE OR REPLACE VIEW regular27.invoice_holds AS
      SELECT NULL::uuid AS registration_id,NULL::text AS reason,NULL::timestamptz AS since WHERE false;
  END IF;
  IF to_regclass('regular27.lms_guard') IS NULL THEN
    CREATE OR REPLACE VIEW regular27.processing_holds AS
      SELECT NULL::uuid AS registration_id,NULL::text AS problem,NULL::timestamptz AS since WHERE false;
  ELSE
    CREATE OR REPLACE VIEW regular27.processing_holds AS
      SELECT c.registration_id,'preflight_' || c.issue AS problem,c.issue_since AS since
        FROM regular27.lms_bill_checks c JOIN regular27.registrations r ON r.id=c.registration_id
        WHERE r.state='waiting' AND c.issue IS NOT NULL
          AND NOT EXISTS(SELECT FROM regular27.invoice_holds h WHERE h.registration_id=r.id)
      UNION ALL
      SELECT registration_id,reason,since FROM regular27.invoice_holds
      UNION ALL
      SELECT g.registration_id,g.reason,
        CASE WHEN g.reason='stale' AND g.event_at<=now()-interval '24 hours'
             THEN g.event_at+interval '24 hours' ELSE g.event_at END
        FROM regular27.lms_guard g WHERE g.reason IS NOT NULL;
  END IF;
END
$holds$;
REVOKE ALL ON regular27.processing_holds,regular27.guide_status,regular27.invoice_holds FROM PUBLIC;
CREATE OR REPLACE VIEW regular27.alert_candidates WITH (security_barrier=true) AS
WITH last_card AS (
  SELECT registration_id, max(checked_at) OVER () + interval '15 minutes' AS due
  FROM regular27.card_checks JOIN regular27.confirmed_enrollments USING(registration_id)
  ORDER BY confirmed_at,registration_id LIMIT 1
)
SELECT r.id AS registration_id, s.student_key, s.name AS student_name,
       s.student_phone, coalesce(s.guardian_phone,'') AS guardian_phone,
       CASE WHEN r.mode='online' THEN '온라인' ELSE r.section->>'campus' END AS campus,
       CASE WHEN a.stage='paid' THEN 'registration' ELSE 'error' END AS kind,
       a.stage, a.problem, a.event_at,
       CASE WHEN a.stage='paid' THEN 'paid'
            WHEN a.stage='reissue' THEN 'reissue:' || q.receipt_id::text
            ELSE a.stage || ':' || a.problem END AS event_key,
       -- Keep legacy keys stable. A retry within the same incident must not
       -- advance its clock, even when the provider changes the next poll time.
       CASE
         WHEN a.stage IN ('billing','lms') AND a.problem=hold.problem THEN hold.since
         WHEN a.stage='cards' AND a.problem<>'delayed' THEN c.alert_since
         WHEN a.stage='cardSync' THEN file.due
         WHEN a.stage='discord' AND a.problem='invite_pending' THEN d.invite_started_at
         WHEN a.stage='discord' AND a.problem='delayed' THEN d.check_started_at
         WHEN a.stage='discord' AND a.problem<>'delayed' THEN d.alert_since
         WHEN a.stage='payment' AND a.problem='delayed' THEN b.checked_at
         WHEN a.stage IN ('billing','payment') AND a.problem<>'delayed' THEN b.alert_since
         WHEN a.stage='lms' AND a.problem<>'delayed' THEN l.alert_since
         WHEN a.stage='roster' THEN j.alert_since
         WHEN a.stage='welcome' AND a.problem IN ('failed','timeout') THEN wd.event_at
       END AS incident_at
FROM regular27.registrations r
JOIN regular27.students s USING (student_key)
LEFT JOIN regular27.bills b ON b.registration_id=r.id
LEFT JOIN regular27.processing_holds hold ON hold.registration_id=r.id
LEFT JOIN regular27.confirmed_enrollments e ON e.registration_id=r.id
LEFT JOIN regular27.lms_jobs l ON l.registration_id=r.id
LEFT JOIN regular27.roster_jobs j ON j.registration_id=r.id
LEFT JOIN regular27.discord_links d ON d.registration_id=r.id
LEFT JOIN regular27.discord_pauses p ON p.registration_id=r.id
LEFT JOIN regular27.welcome_messages w ON w.registration_id=r.id
LEFT JOIN regular27.card_checks c ON c.registration_id=r.id
LEFT JOIN last_card file ON file.registration_id=r.id
LEFT JOIN regular27.delivery_status wd ON wd.receipt_id=w.receipt_id AND wd.channel='welcome'
LEFT JOIN regular27.guide_status guide ON guide.registration_id=r.id
LEFT JOIN LATERAL (
  SELECT receipt_id, state, requested_at, reserved_at, finished_at
  FROM regular27.discord_reissues
  WHERE registration_id=r.id AND generation=d.generation
  ORDER BY requested_at DESC,receipt_id LIMIT 1
) q ON d.state='issued'
LEFT JOIN regular27.delivery_status qd ON qd.receipt_id=q.receipt_id AND qd.channel='reissue'
CROSS JOIN LATERAL (SELECT
  e.registration_id IS NOT NULL AND p.registration_id IS NULL AS can_link,
  CASE WHEN r.state='waiting' THEN r.created_at
       WHEN r.state='reserved' THEN LEAST(b.next_check,CASE WHEN b.check_token IS NOT NULL THEN
         coalesce(b.checked_at,b.reserved_at)+CASE
           WHEN b.checked_at IS NULL THEN interval '1 minute'
           WHEN b.read_failures>0 THEN interval '10 minutes'
           WHEN b.checked_at-b.reserved_at<interval '1 hour' THEN interval '30 seconds'
           WHEN b.checked_at-b.reserved_at<interval '1 day' THEN interval '5 minutes'
           ELSE interval '1 hour' END END) END + interval '15 minutes' AS bill_overdue,
  CASE WHEN l.state='running' THEN least(l.lease_until,l.next_try+interval '10 minutes')
       ELSE coalesce(l.next_try,r.confirmed_at) END + interval '15 minutes' AS lms_overdue,
  greatest(l.tag_updated_at,l.finished_at) + interval '10 minutes' AS tag_overdue,
  CASE WHEN d.check_started_at IS NOT NULL THEN d.check_started_at
       WHEN d.state='checking' AND d.room_id IS NULL AND NOT d.room_started AND d.failures=0 THEN d.bound_at
       ELSE coalesce(d.lease_until,d.next_try,d.last_check,d.bound_at) END
    + interval '15 minutes' AS discord_overdue
) AS f
-- One outcome per stage, irrespective of polling frequency. Use the actual
-- transition (or a conservative lower bound) for activation cutoffs, never now().
CROSS JOIN LATERAL (VALUES
  ('paid', CASE WHEN r.source='web' AND e.registration_id IS NOT NULL THEN 'paid' END, r.confirmed_at),
  ('billing', CASE
    WHEN r.state='waiting' AND hold.problem='paused' THEN NULL
    WHEN r.state='waiting' AND hold.problem IS NOT NULL THEN hold.problem
    WHEN r.state='waiting' AND b.registration_id IS NULL AND f.bill_overdue<=now() THEN 'delayed'
    WHEN b.phase='review' AND b.reason='quote' AND b.sent_at IS NULL THEN 'quote'
    WHEN b.phase='sending' AND f.bill_overdue<=now() THEN 'send_unknown' END,
    CASE WHEN r.state='waiting' AND hold.problem IS NOT NULL THEN hold.since
         WHEN b.phase='review' THEN coalesce(b.alert_since,b.reserved_at) ELSE f.bill_overdue END),
  ('payment', CASE WHEN r.state='reserved' THEN CASE
    WHEN b.phase='review' AND (b.reason<>'quote' OR b.sent_at IS NOT NULL) THEN b.reason
    WHEN b.phase IN ('waiting','uncertain') AND b.reason='account' THEN 'account'
    WHEN b.phase IN ('waiting','uncertain') AND b.read_failures>=3 THEN 'read_failed'
    WHEN b.phase IN ('waiting','uncertain') AND f.bill_overdue<=now() THEN 'delayed' END END,
    CASE WHEN b.phase='review' OR b.reason='account' OR b.read_failures>=3
         THEN coalesce(b.alert_since,b.checked_at,b.reserved_at) ELSE f.bill_overdue END),
  ('lms', CASE WHEN r.state='confirmed' THEN CASE
    WHEN hold.problem='paused' THEN NULL
    WHEN hold.problem='stale' THEN 'stale'
    WHEN l.state='review' OR (l.state='running' AND l.attempts>5 AND l.issue IS NOT NULL) THEN l.issue
    WHEN l.state IS NULL AND f.lms_overdue<=now() THEN 'missing'
    WHEN l.state IN ('pending','running') AND f.lms_overdue<=now() THEN 'delayed' END END,
    CASE WHEN hold.problem='stale' THEN hold.since
         WHEN l.alert_since IS NOT NULL THEN l.alert_since
          WHEN l.state='review' OR (l.state='running' AND l.attempts>5 AND l.issue IS NOT NULL)
            THEN coalesce(l.linked_at,r.confirmed_at)
         ELSE f.lms_overdue END),
  ('tag', CASE WHEN l.state IN ('done','manual') THEN CASE
    WHEN l.tag_state='review' THEN 'review'
    WHEN l.tag_state IN ('pending','running') AND f.tag_overdue<=now() THEN 'delayed' END END,
    CASE WHEN l.tag_state='review' THEN greatest(l.tag_updated_at,l.finished_at) ELSE f.tag_overdue END),
  ('welcome', CASE WHEN f.can_link THEN CASE
    WHEN d.registration_id IS NULL AND r.confirmed_at<=now()-interval '15 minutes' THEN 'delayed'
    WHEN guide.state='delivered' THEN NULL
    WHEN wd.state IN ('failed','timeout') AND (guide.state IS NOT NULL OR
      (d.state='issued' AND d.generation=1 AND q.receipt_id IS NULL)) THEN wd.state
    WHEN guide.state='unknown' AND w.state IN ('review','sending') THEN 'unconfirmed'
    WHEN d.state='issued' AND d.generation=1 AND q.receipt_id IS NULL AND
      (w.state='review' OR (w.state='sending' AND w.reserved_at<=now()-interval '2 minutes'))
      THEN 'unconfirmed' END END,
    CASE WHEN wd.state IN ('failed','timeout') THEN wd.event_at
         WHEN w.state IS NULL THEN r.confirmed_at+interval '15 minutes'
         ELSE coalesce(w.finished_at,w.reserved_at+interval '2 minutes') END),
  ('discord', CASE WHEN f.can_link THEN CASE
    WHEN d.state='review' THEN d.issue
    WHEN d.state='invite' AND d.invite_started_at<=now()-interval '15 minutes' THEN 'invite_pending'
    WHEN (d.state IN ('checking','creating') OR (d.state IN ('invite','rules') AND d.failures>0))
      AND f.discord_overdue<=now() THEN 'delayed' END END,
    CASE WHEN d.state='review' THEN coalesce(d.alert_since,d.last_check,d.bound_at)
         WHEN d.state='invite' AND d.invite_started_at IS NOT NULL THEN d.invite_started_at+interval '15 minutes'
         ELSE f.discord_overdue END),
  ('reissue', CASE WHEN f.can_link AND d.state='issued' THEN CASE
    WHEN qd.state IN ('failed','timeout') THEN qd.state
    WHEN q.state='review' OR (q.state='sending' AND q.reserved_at<=now()-interval '2 minutes') THEN 'unconfirmed'
    WHEN q.state='queued' AND q.requested_at<=now()-interval '5 minutes' THEN 'delayed'
    WHEN q.state='cancelled' AND q.finished_at>=q.requested_at+interval '5 minutes' THEN 'delayed' END END,
    coalesce(CASE WHEN qd.state IN ('failed','timeout') THEN qd.event_at END,
      q.finished_at,q.reserved_at+interval '2 minutes',q.requested_at+interval '5 minutes')),
  ('cardSync', CASE WHEN file.due<=now() THEN 'stale' END, file.due),
  ('cards', CASE WHEN e.registration_id IS NOT NULL THEN CASE
    WHEN c.status='review' THEN c.reason
    WHEN c.registration_id IS NULL AND r.confirmed_at<=now()-interval '15 minutes' THEN 'delayed' END END,
    CASE WHEN c.status='review' THEN coalesce(c.alert_since,r.confirmed_at) ELSE r.confirmed_at+interval '15 minutes' END),
  ('roster', CASE WHEN r.state='confirmed' THEN CASE
    WHEN j.state='review' THEN 'review'
    WHEN (j.state IS NULL OR j.state='pending') AND
      coalesce(least(j.alert_since,j.next_try),r.confirmed_at)<=now()-interval '15 minutes' THEN 'delayed' END END,
    CASE WHEN j.state='review' THEN coalesce(j.alert_since,greatest(r.confirmed_at,j.next_try-interval '1 minute'*least(j.attempts,5)))
         ELSE coalesce(least(j.alert_since,j.next_try),r.confirmed_at)+interval '15 minutes' END)
) AS a(stage,problem,event_at)
WHERE a.problem IS NOT NULL AND NOT s.preexisting AND s.student_phone IS NOT NULL
  AND (r.source='onsite' OR r.web_quote->>'productId' ~
    '^(operon-2027|p1-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$');
REVOKE ALL ON regular27.alert_candidates FROM PUBLIC;
