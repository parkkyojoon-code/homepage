-- Track only acceptances after rollout. Never mutate a send reservation during
-- a status check, or replay links and alerts when a result is late or unknown.
CREATE TABLE regular27.delivery_monitor (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled_at timestamptz NOT NULL DEFAULT now(),
  seen_at timestamptz,
  lookup_denied boolean NOT NULL DEFAULT false
);
INSERT INTO regular27.delivery_monitor DEFAULT VALUES;

CREATE TABLE regular27.delivery_checks (
  channel text NOT NULL CHECK (channel IN ('welcome','reissue','registration','error')),
  receipt_id uuid NOT NULL,
  PRIMARY KEY(channel,receipt_id),
  result text NOT NULL DEFAULT 'pending' CHECK (result IN ('pending','failed','delivered')),
  checked_at timestamptz,
  next_try timestamptz,
  lease uuid,
  CHECK (lease IS NULL OR (result='pending' AND next_try IS NOT NULL)),
  CHECK (result='pending' OR (checked_at IS NOT NULL AND next_try IS NULL))
);

-- No message bodies, recipient phone numbers, private URLs or login tokens.
-- Each source already has an immutable unique receipt_id. Separate the channels
-- as well so that IDs from different senders can never displace one another.
CREATE VIEW regular27.delivery_receipts WITH (security_barrier=true) AS
  SELECT a.* FROM regular27.delivery_monitor m CROSS JOIN (
    SELECT receipt_id,registration_id,'welcome'::text AS channel,'welcome'::text AS stage,
           message_id,finished_at AS accepted_at
    FROM regular27.welcome_messages WHERE state='accepted'
    UNION ALL
    SELECT receipt_id,registration_id,'reissue','reissue',message_id,finished_at
    FROM regular27.discord_reissues WHERE state='accepted'
    UNION ALL
    SELECT receipt_id,registration_id,kind,stage,message_id,finished_at
    FROM regular27.alert_deliveries WHERE state='accepted'
  ) a WHERE m.singleton AND a.accepted_at>=m.enabled_at AND a.message_id IS NOT NULL;

-- Compute the timeout from the original acceptance even if the checker
-- stopped entirely. A later authoritative result supersedes the timeout.
CREATE VIEW regular27.delivery_status WITH (security_barrier=true) AS
  SELECT a.receipt_id,a.registration_id,a.channel,a.stage,a.accepted_at,
    CASE WHEN c.result IN ('delivered','failed') THEN c.result
         WHEN now()>=a.accepted_at+interval '15 minutes' THEN 'timeout'
         ELSE 'pending' END AS state,
    CASE WHEN c.result IN ('delivered','failed') THEN c.checked_at
         ELSE a.accepted_at+interval '15 minutes' END AS event_at
  FROM regular27.delivery_receipts a LEFT JOIN regular27.delivery_checks c USING(channel,receipt_id);

-- Render issues by internal student number only. Distinguish an initial
-- operator dispatch without an acknowledgement from an accepted message.
CREATE VIEW regular27.delivery_board WITH (security_barrier=true) AS
  SELECT r.student_key,a.channel,a.stage,a.accepted_at AS sent_at,a.state
  FROM regular27.delivery_status a JOIN regular27.registrations r ON r.id=a.registration_id
  WHERE a.state IN ('failed','timeout')
  UNION ALL
  SELECT r.student_key,d.kind,d.stage,d.started_at,'unconfirmed'
  FROM regular27.alert_deliveries d JOIN regular27.registrations r ON r.id=d.registration_id
  WHERE d.state='review' OR (d.state='sending' AND d.started_at<=now()-interval '3 minutes');

REVOKE ALL ON regular27.delivery_monitor,regular27.delivery_checks,regular27.delivery_receipts,
  regular27.delivery_status,regular27.delivery_board FROM PUBLIC;
