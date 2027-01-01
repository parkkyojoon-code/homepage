-- Only first registrations accepted through the new Operon handlers. A queued
-- LMS job marks the intake path. Its progress and the Sheets export never gate Discord.
CREATE VIEW regular27.discord_eligible AS
SELECT r.id AS registration_id,r.student_key,r.class_id,r.class_label,r.confirmed_at,
       l.state AS lms_state
FROM regular27.registrations r
JOIN regular27.students s USING(student_key)
JOIN regular27.lms_jobs l ON l.registration_id=r.id
LEFT JOIN regular27.bills b ON b.registration_id=r.id
WHERE r.state='confirmed' AND NOT s.preexisting AND s.student_phone IS NOT NULL
  AND r.section->>'classId'=r.class_id AND r.section->>'mode'=r.mode
  AND EXISTS(SELECT 1 FROM regular27.requests q WHERE q.registration_id=r.id AND q.source=r.source)
  AND ((r.source='web' AND r.web_quote->>'productId'='operon-2027'
        AND r.web_quote->'section'=r.section AND r.web_quote->'student'->>'studentPhone'=s.student_phone
        AND b.phase='paid' AND b.paid_at IS NOT NULL AND r.paid_amount=r.tuition+r.textbook_fee)
    OR (r.source='onsite' AND r.mode='offline' AND b.registration_id IS NULL
        AND r.evidence->>'kind' IN ('roster','receipt') AND r.checked_by IS NOT NULL));

-- No backfill. A link is minted only on a specific confirmed registration.
CREATE TABLE regular27.discord_links (
  registration_id uuid PRIMARY KEY REFERENCES regular27.registrations,
  generation integer NOT NULL DEFAULT 1 CHECK(generation>0),
  token_hash text UNIQUE,
  issued_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now()+interval '48 hours',
  discord_id text UNIQUE CHECK(discord_id ~ '^[1-9][0-9]{16,19}$'),
  bound_at timestamptz,
  state text NOT NULL DEFAULT 'issued' CHECK(state IN ('issued','checking','invite','rules','creating','ready','review')),
  issue text CHECK(issue IN ('identity','role','invite','room','auth','settings','network')),
  guild_id text,
  role_id text,
  category_id text,
  invite_code text,
  invite_until timestamptz,
  invite_requested boolean NOT NULL DEFAULT true,
  role_started boolean NOT NULL DEFAULT false,
  room_started boolean NOT NULL DEFAULT false,
  room_id text UNIQUE,
  ready_at timestamptz,
  next_try timestamptz DEFAULT NULL,
  last_check timestamptz,
  failures integer NOT NULL DEFAULT 0,
  lease uuid,
  lease_until timestamptz,
  CHECK ((lease IS NULL)=(lease_until IS NULL)),
  CHECK ((state='issued')=(discord_id IS NULL)),
  CHECK ((bound_at IS NULL)=(discord_id IS NULL)),
  CHECK ((invite_code IS NULL)=(invite_until IS NULL)),
  CHECK (invite_code IS NULL OR state='invite'),
  CHECK ((state='ready')=(ready_at IS NOT NULL)),
  CHECK (state<>'ready' OR (room_id IS NOT NULL AND role_id IS NOT NULL AND guild_id IS NOT NULL)),
  CHECK (state<>'review' OR issue IS NOT NULL),
  CHECK (state NOT IN ('review','ready','issued') OR next_try IS NULL)
);
CREATE INDEX discord_next ON regular27.discord_links(next_try) WHERE next_try IS NOT NULL;

-- Store only hashes for URL tokens, browser sessions, OAuth states and attempts.
-- No OAuth access/refresh tokens, payer data, or login secrets.
CREATE TABLE regular27.discord_sessions (
  session_hash text PRIMARY KEY,
  registration_id uuid NOT NULL REFERENCES regular27.discord_links ON DELETE CASCADE,
  generation integer NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT now()+interval '24 hours',
  oauth_hash text UNIQUE,
  oauth_until timestamptz,
  attempt_hash text,
  candidate_id text,
  candidate_name text,
  authorized boolean NOT NULL DEFAULT false,
  CHECK ((candidate_id IS NULL)=(candidate_name IS NULL)),
  CHECK (NOT authorized OR candidate_id IS NOT NULL)
);
CREATE INDEX discord_session_registration ON regular27.discord_sessions(registration_id);
CREATE INDEX discord_session_expiry ON regular27.discord_sessions(expires_at);
