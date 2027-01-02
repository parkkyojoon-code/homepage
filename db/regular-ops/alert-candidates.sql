-- Install after 011. The sender sees only currently actionable rows. Keep
-- links, Discord IDs, contents of quotes, payer numbers and receipts private.
CREATE OR REPLACE VIEW regular27.alert_candidates WITH (security_barrier=true) AS
SELECT r.id AS registration_id, s.student_key, s.name AS student_name,
       s.student_phone, coalesce(s.guardian_phone,'') AS guardian_phone,
       CASE WHEN r.mode='online' THEN '온라인' ELSE r.section->>'campus' END AS campus,
       CASE WHEN a.stage='paid' THEN 'registration' ELSE 'error' END AS kind,
       a.stage, a.problem, a.event_at,
       CASE WHEN a.stage='paid' THEN 'paid'
            WHEN a.stage='reissue' THEN 'reissue:' || q.receipt_id::text
            ELSE a.stage || ':' || a.problem END AS event_key
FROM regular27.registrations r
JOIN regular27.students s USING (student_key)
LEFT JOIN regular27.bills b ON b.registration_id=r.id
LEFT JOIN regular27.confirmed_enrollments e ON e.registration_id=r.id
LEFT JOIN regular27.lms_jobs l ON l.registration_id=r.id
LEFT JOIN regular27.roster_jobs j ON j.registration_id=r.id
LEFT JOIN regular27.discord_links d ON d.registration_id=r.id
LEFT JOIN regular27.discord_pauses p ON p.registration_id=r.id
LEFT JOIN regular27.welcome_messages w ON w.registration_id=r.id
LEFT JOIN regular27.card_checks c ON c.registration_id=r.id
LEFT JOIN LATERAL (
  SELECT receipt_id, state, requested_at, reserved_at, finished_at
  FROM regular27.discord_reissues
  WHERE registration_id=r.id AND generation=d.generation
  ORDER BY requested_at DESC,receipt_id LIMIT 1
) q ON d.state='issued'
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
  -- Student refreshes can keep moving next_try. Only initial, unassigned
  -- checks have a fixed start at binding. A room recheck may be months later.
  CASE WHEN d.state='checking' AND d.room_id IS NULL AND d.failures=0 THEN d.bound_at
       ELSE coalesce(d.lease_until,d.next_try,d.last_check,d.bound_at) END
    + interval '15 minutes' AS discord_overdue
) AS f
-- One outcome per stage, irrespective of polling frequency. Use the actual
-- transition (or a conservative lower bound) for activation cutoffs, never now().
CROSS JOIN LATERAL (VALUES
  ('paid', CASE WHEN r.source='web' AND e.registration_id IS NOT NULL THEN 'paid' END, r.confirmed_at),
  ('billing', CASE
    WHEN r.state='waiting' AND b.registration_id IS NULL AND f.bill_overdue<=now() THEN 'delayed'
    WHEN b.phase='review' AND b.reason='quote' AND b.sent_at IS NULL THEN 'quote'
    WHEN b.phase='sending' AND f.bill_overdue<=now() THEN 'send_unknown' END,
    CASE WHEN b.phase='review' THEN b.reserved_at ELSE f.bill_overdue END),
  ('payment', CASE WHEN r.state='reserved' THEN CASE
    WHEN b.phase='review' AND (b.reason<>'quote' OR b.sent_at IS NOT NULL) THEN b.reason
    WHEN b.phase IN ('waiting','uncertain') AND b.reason='account' THEN 'account'
    WHEN b.phase IN ('waiting','uncertain') AND b.read_failures>=3 THEN 'read_failed'
    WHEN b.phase IN ('waiting','uncertain') AND f.bill_overdue<=now() THEN 'delayed' END END,
    CASE WHEN b.phase='review' OR b.reason='account' OR b.read_failures>=3
         THEN coalesce(b.checked_at,b.reserved_at) ELSE f.bill_overdue END),
  ('lms', CASE WHEN r.state='confirmed' THEN CASE
    WHEN l.state='review' THEN l.issue
    WHEN l.state IS NULL AND f.lms_overdue<=now() THEN 'missing'
    WHEN l.state IN ('pending','running') AND f.lms_overdue<=now() THEN 'delayed' END END,
    CASE WHEN l.state='review' THEN greatest(r.confirmed_at,l.linked_at,l.next_try-interval '1 minute')
         ELSE f.lms_overdue END),
  ('tag', CASE WHEN l.state IN ('done','manual') THEN CASE
    WHEN l.tag_state='review' THEN 'review'
    WHEN l.tag_state IN ('pending','running') AND f.tag_overdue<=now() THEN 'delayed' END END,
    CASE WHEN l.tag_state='review' THEN greatest(l.tag_updated_at,l.finished_at) ELSE f.tag_overdue END),
  ('welcome', CASE WHEN f.can_link THEN CASE
    WHEN d.registration_id IS NULL AND r.confirmed_at<=now()-interval '15 minutes' THEN 'delayed'
    WHEN d.state='issued' AND d.generation=1 AND q.receipt_id IS NULL AND
      (w.state='review' OR (w.state='sending' AND w.reserved_at<=now()-interval '2 minutes'))
      THEN 'unconfirmed' END END,
    CASE WHEN w.state IS NULL THEN r.confirmed_at+interval '15 minutes'
         ELSE coalesce(w.finished_at,w.reserved_at+interval '2 minutes') END),
  ('discord', CASE WHEN f.can_link THEN CASE
    WHEN d.state='review' THEN d.issue
    WHEN (d.state IN ('checking','creating') OR (d.state IN ('invite','rules') AND d.failures>0))
      AND f.discord_overdue<=now() THEN 'delayed' END END,
    CASE WHEN d.state='review' THEN coalesce(d.last_check,d.bound_at) ELSE f.discord_overdue END),
  ('reissue', CASE WHEN f.can_link AND d.state='issued' THEN CASE
    WHEN q.state='review' OR (q.state='sending' AND q.reserved_at<=now()-interval '2 minutes') THEN 'unconfirmed'
    WHEN q.state='queued' AND q.requested_at<=now()-interval '5 minutes' THEN 'delayed'
    WHEN q.state='cancelled' AND q.finished_at>=q.requested_at+interval '5 minutes' THEN 'delayed' END END,
    coalesce(q.finished_at,q.reserved_at+interval '2 minutes',q.requested_at+interval '5 minutes')),
  ('cards', CASE WHEN e.registration_id IS NOT NULL THEN CASE
    WHEN c.status='review' THEN c.reason
    WHEN c.registration_id IS NULL AND r.confirmed_at<=now()-interval '15 minutes' THEN 'delayed' END END,
    CASE WHEN c.status='review' THEN r.confirmed_at ELSE r.confirmed_at+interval '15 minutes' END),
  ('roster', CASE WHEN r.state='confirmed' THEN CASE
    WHEN j.state='review' THEN 'review'
    WHEN (j.state IS NULL OR j.state='pending') AND
      coalesce(j.next_try,r.confirmed_at)<=now()-interval '15 minutes' THEN 'delayed' END END,
    CASE WHEN j.state='review' THEN greatest(r.confirmed_at,j.next_try-interval '1 minute'*least(j.attempts,5))
         ELSE coalesce(j.next_try,r.confirmed_at)+interval '15 minutes' END)
) AS a(stage,problem,event_at)
WHERE a.problem IS NOT NULL AND NOT s.preexisting AND s.student_phone IS NOT NULL
  AND (r.source='onsite' OR r.web_quote->>'productId' ~
    '^(operon-2027|p1-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$');
REVOKE ALL ON regular27.alert_candidates FROM PUBLIC;
