-- Keep the pre-existing intake definition and the card_board dependency intact.
-- Pausing a student's Discord access never edits payment, LMS, or card records.
CREATE TABLE regular27.discord_pauses (
  registration_id uuid PRIMARY KEY REFERENCES regular27.discord_links,
  paused_at timestamptz NOT NULL DEFAULT now()
);
ALTER VIEW regular27.discord_eligible RENAME TO confirmed_enrollments;
CREATE VIEW regular27.discord_eligible AS
  SELECT e.* FROM regular27.confirmed_enrollments e
  WHERE NOT EXISTS (SELECT 1 FROM regular27.discord_pauses p WHERE p.registration_id=e.registration_id);

CREATE TABLE regular27.discord_resume_attempts (
  state_hash text PRIMARY KEY,
  verifier_hash text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX discord_resume_expiry ON regular27.discord_resume_attempts(expires_at);

-- One row per accepted request, not per retry. No plaintext phone numbers,
-- links, or SMS bodies. A requested replacement cannot invalidate a working
-- link until the student actually presents the new token.
CREATE TABLE regular27.discord_reissues (
  receipt_id uuid PRIMARY KEY,
  registration_id uuid NOT NULL REFERENCES regular27.discord_links,
  generation integer NOT NULL CHECK (generation>0),
  recipient_hash text NOT NULL,
  token_hash text UNIQUE,
  requested_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now()+interval '48 hours',
  state text NOT NULL CHECK (state IN ('queued','sending','accepted','review','cancelled')),
  reserved_at timestamptz,
  finished_at timestamptz,
  message_id text UNIQUE CHECK (length(message_id) BETWEEN 1 AND 120)
);
CREATE INDEX discord_reissue_history ON regular27.discord_reissues(registration_id,requested_at DESC);
CREATE INDEX discord_reissue_pending ON regular27.discord_reissues(requested_at) WHERE state IN ('queued','sending');
