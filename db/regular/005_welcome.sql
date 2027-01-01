-- One dispatch reservation per first registration. Neither the one-use link nor
-- any response text, phone, account credential or address is duplicated here.
CREATE TABLE regular27.welcome_messages (
  registration_id uuid PRIMARY KEY REFERENCES regular27.discord_links,
  receipt_id uuid UNIQUE NOT NULL,
  state text NOT NULL CHECK (state IN ('sending','accepted','review')),
  reserved_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  message_id text UNIQUE CHECK (length(message_id) BETWEEN 1 AND 120),
  reason text CHECK (reason IN ('unconfirmed','interrupted')),
  CHECK ((state='sending')=(finished_at IS NULL)),
  CHECK ((state='accepted')=(message_id IS NOT NULL)),
  CHECK ((state='review')=(reason IS NOT NULL))
);
CREATE INDEX welcome_unfinished ON regular27.welcome_messages(reserved_at) WHERE state='sending';

CREATE TABLE regular27.card_checks (
  registration_id uuid PRIMARY KEY REFERENCES regular27.registrations,
  status text NOT NULL CHECK (status IN ('missing','review','submitted')),
  shipping text NOT NULL CHECK (shipping IN ('pickup','pending','incomplete','provided')),
  reason text CHECK (reason IN ('identity','duplicate','class','invalid')),
  checked_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status='review')=(reason IS NOT NULL)),
  CHECK (status='submitted' OR shipping IN ('pickup','pending'))
);
CREATE TABLE regular27.card_sync (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  failed boolean NOT NULL DEFAULT false
);
INSERT INTO regular27.card_sync DEFAULT VALUES;

-- Stale observations and an interrupted read must not prompt duplicate forms.
CREATE VIEW regular27.card_board AS
SELECT e.registration_id,r.mode,c.checked_at,
       CASE WHEN current_check.ok THEN c.status ELSE 'waiting' END AS status,
       CASE WHEN r.mode='offline' THEN 'pickup' WHEN current_check.ok THEN c.shipping ELSE 'pending' END AS shipping,
       CASE WHEN current_check.ok THEN c.reason END AS reason,
       (t.failed OR c.checked_at < now()-interval '15 minutes') AS delayed
FROM regular27.discord_eligible e
JOIN regular27.registrations r ON r.id=e.registration_id
LEFT JOIN regular27.card_checks c USING(registration_id)
JOIN regular27.card_sync t ON t.singleton
CROSS JOIN LATERAL (SELECT NOT t.failed AND c.checked_at >= now()-interval '15 minutes' AS ok) current_check;
