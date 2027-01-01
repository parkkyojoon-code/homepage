-- One academy, one first registration per student in the 2027 regular course.
-- The operator applies this script once, inside a transaction. Never reset on start.
CREATE SCHEMA regular27;
REVOKE ALL ON SCHEMA regular27 FROM PUBLIC;

CREATE TABLE regular27.intake (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  roster_imported_at timestamptz,
  roster_file text,
  master_gid integer,
  january_gid integer,
  next_number integer NOT NULL DEFAULT 8 CHECK (next_number >= 8),
  offer jsonb CHECK (jsonb_typeof(offer) = 'object')
);
INSERT INTO regular27.intake DEFAULT VALUES;

CREATE TABLE regular27.students (
  student_key text PRIMARY KEY CHECK (student_key ~ '^R27-[0-9]{3,}$'),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  student_phone text UNIQUE CHECK (student_phone ~ '^010[0-9]{8}$'),
  guardian_phone text CHECK (guardian_phone ~ '^010[0-9]{8}$'),
  preexisting boolean NOT NULL DEFAULT false,
  CHECK (student_phone IS NOT NULL OR (preexisting AND guardian_phone IS NOT NULL))
);
CREATE INDEX students_guardian_idx ON regular27.students (guardian_phone);

CREATE TABLE regular27.registrations (
  id uuid PRIMARY KEY,
  student_key text NOT NULL UNIQUE REFERENCES regular27.students,
  class_id text NOT NULL,
  class_label text NOT NULL,
  -- Month is derived only at confirmation. Unpaid applications have no roster month.
  month text CHECK (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  mode text NOT NULL CHECK (mode IN ('online','offline')),
  source text NOT NULL CHECK (source IN ('web','onsite')),
  state text NOT NULL CHECK (state IN ('waiting','reserved','confirmed')),
  tuition integer NOT NULL CHECK (tuition > 0),
  textbook_fee integer NOT NULL CHECK (textbook_fee >= 0),
  section jsonb NOT NULL,
  web_quote jsonb,
  evidence jsonb,
  checked_by text,
  paid_amount integer CHECK (paid_amount > 0),
  paid_on date,
  confirmed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((state='confirmed') = (confirmed_at IS NOT NULL)),
  CHECK ((state='confirmed') = (month IS NOT NULL)),
  CHECK (month IS NULL OR month = CASE WHEN source='web' THEN to_char(paid_on, 'YYYY-MM')
    ELSE to_char(confirmed_at AT TIME ZONE 'Asia/Seoul', 'YYYY-MM') END),
  CHECK ((paid_amount IS NULL) = (paid_on IS NULL)),
  CHECK (source <> 'onsite' OR (state='confirmed' AND mode='offline' AND textbook_fee=0
    AND evidence IS NOT NULL AND evidence ? 'kind' AND evidence ? 'reference'
    AND NULLIF(btrim(checked_by),'') IS NOT NULL AND (
      (evidence->>'kind'='roster' AND paid_amount IS NULL)
      OR (evidence->>'kind'='receipt' AND paid_amount IS NOT NULL)))),
  CHECK (source <> 'web' OR (web_quote IS NOT NULL AND checked_by IS NULL AND evidence IS NULL
    AND (state='confirmed') = (paid_amount IS NOT NULL)
    AND (paid_amount IS NULL OR paid_amount=tuition::bigint+textbook_fee)))
);
CREATE TABLE regular27.requests (
  request_key uuid PRIMARY KEY,
  fingerprint text NOT NULL,
  registration_id uuid NOT NULL REFERENCES regular27.registrations,
  source text NOT NULL CHECK (source IN ('web','onsite')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE regular27.bills (
  registration_id uuid PRIMARY KEY REFERENCES regular27.registrations,
  account text NOT NULL CHECK(length(btrim(account))>0),
  bill_id text NOT NULL CHECK (bill_id ~ '^[0-9]{20}$'),
  reserved_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz,
  UNIQUE (account,bill_id)
);
CREATE TABLE regular27.roster_jobs (
  registration_id uuid PRIMARY KEY REFERENCES regular27.registrations,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','synced','review')),
  next_try timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  lease uuid,
  synced_at timestamptz,
  CHECK ((state='synced') = (synced_at IS NOT NULL)),
  CHECK (state='pending' OR lease IS NULL)
);
CREATE INDEX pending_roster_jobs ON regular27.roster_jobs (next_try) WHERE state='pending';
