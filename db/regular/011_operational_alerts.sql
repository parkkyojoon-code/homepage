-- Null tag state leaves existing students and pre-migration enrollments alone.
ALTER TABLE regular27.lms_jobs
  ADD COLUMN tag_state text CHECK (tag_state IN ('pending','running','done','review')),
  ADD COLUMN tag_updated_at timestamptz,
  ADD CONSTRAINT tag_attempt_time CHECK ((tag_state IS NULL) = (tag_updated_at IS NULL));

CREATE TABLE regular27.alert_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  version uuid NOT NULL DEFAULT gen_random_uuid(),
  registration_phone text CHECK (registration_phone ~ '^010[0-9]{8}$'),
  registration_since timestamptz,
  error_phone text CHECK (error_phone ~ '^010[0-9]{8}$'),
  error_since timestamptz,
  worker_seen_at timestamptz,
  registration_ready boolean NOT NULL DEFAULT false,
  error_ready boolean NOT NULL DEFAULT false,
  CHECK ((registration_phone IS NULL) = (registration_since IS NULL)),
  CHECK ((error_phone IS NULL) = (error_since IS NULL))
);
INSERT INTO regular27.alert_settings DEFAULT VALUES;

-- One reservation per incident, independent of recipient or template changes.
-- Never copy student/recipient phone numbers, raw exceptions or message bodies here.
CREATE TABLE regular27.alert_deliveries (
  registration_id uuid NOT NULL REFERENCES regular27.registrations,
  kind text NOT NULL CHECK(kind IN ('registration','error')),
  stage text NOT NULL,
  event_key text NOT NULL CHECK (length(event_key) BETWEEN 1 AND 240),
  receipt_id uuid UNIQUE NOT NULL,
  state text NOT NULL CHECK (state IN ('sending','accepted','review')),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  message_id text UNIQUE,
  PRIMARY KEY (registration_id,kind,event_key),
  CHECK ((state='sending')=(finished_at IS NULL)),
  CHECK ((state='accepted')=(message_id IS NOT NULL))
);
REVOKE ALL ON regular27.alert_settings, regular27.alert_deliveries FROM PUBLIC;
