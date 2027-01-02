-- Only confirmed delivery of a replacement with the two guide links
-- resolves a failed first message. Never infer delivery from link usage.
ALTER TABLE regular27.discord_reissues ADD COLUMN includes_welcome boolean NOT NULL DEFAULT false;
CREATE VIEW regular27.welcome_recovery WITH (security_barrier=true) AS
  SELECT w.registration_id,
    CASE WHEN d.state='delivered' THEN 'delivered'
         WHEN initial.state='failed' AND (q.receipt_id IS NULL OR d.state='failed') THEN 'needed'
         WHEN (q.state='sending' AND q.reserved_at>now()-interval '2 minutes') OR d.state='pending' THEN 'pending'
         ELSE 'unknown' END AS state
    FROM regular27.welcome_messages w
    LEFT JOIN regular27.delivery_status initial ON initial.channel='welcome' AND initial.receipt_id=w.receipt_id
    LEFT JOIN LATERAL (
      SELECT receipt_id,state,reserved_at FROM regular27.discord_reissues
      WHERE registration_id=w.registration_id AND includes_welcome AND state IN ('sending','review','accepted')
      ORDER BY reserved_at DESC,receipt_id DESC LIMIT 1
    ) q ON true
    LEFT JOIN regular27.delivery_status d ON d.channel='reissue' AND d.receipt_id=q.receipt_id
    WHERE initial.state IN ('failed','timeout') OR w.state='review'
       OR (w.state='sending' AND w.reserved_at<=now()-interval '2 minutes');
REVOKE ALL ON regular27.welcome_recovery FROM PUBLIC;
