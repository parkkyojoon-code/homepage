-- Only new Operon confirmations enqueue work. Previous rosters and manually
-- managed registrations must never become a new batch merely by migrating.
CREATE TABLE regular27.lms_jobs (
  registration_id uuid PRIMARY KEY REFERENCES regular27.registrations,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','running','review','done')),
  tenant_id text NOT NULL,
  student_id bigint CHECK (student_id BETWEEN 1 AND 9007199254740991),
  creation_attempted boolean NOT NULL DEFAULT false,
  linked_at timestamptz,
  next_try timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts>=0),
  lease uuid,
  lease_until timestamptz,
  issue text CHECK (issue IN ('tenant','identity','binding','lookup','create_unknown','payment',
    'payment_read','catalog','course','lesson','auth','enroll','access','unconfirmed','busy')),
  finished_at timestamptz,
  CHECK ((student_id IS NULL)=(linked_at IS NULL)),
  CHECK ((state='running')=(lease IS NOT NULL) AND (lease IS NULL)=(lease_until IS NULL)),
  CHECK ((state='done')=(finished_at IS NOT NULL)),
  CHECK (state<>'done' OR student_id IS NOT NULL),
  CHECK (state<>'review' OR issue IS NOT NULL),
  UNIQUE (tenant_id,student_id)
);
CREATE INDEX regular_lms_pending ON regular27.lms_jobs(next_try,registration_id)
  WHERE state IN ('pending','running');

CREATE TABLE regular27.lms_grants (
  registration_id uuid NOT NULL REFERENCES regular27.lms_jobs,
  lecture_id bigint NOT NULL CHECK (lecture_id BETWEEN 1 AND 9007199254740991),
  -- Null only for all-lesson classroom enrollments.
  first_lesson_id bigint CHECK (first_lesson_id BETWEEN 1 AND 9007199254740991),
  lesson_ids jsonb CHECK (jsonb_typeof(lesson_ids)='array' AND jsonb_array_length(lesson_ids)>0),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','writing','enrolled','applying','done')),
  verified_at timestamptz,
  PRIMARY KEY (registration_id,lecture_id),
  CHECK ((state='done')=(verified_at IS NOT NULL)),
  CHECK (state='pending' OR lesson_ids IS NOT NULL),
  CHECK (first_lesson_id IS NULL OR lesson_ids IS NULL OR lesson_ids=jsonb_build_array(first_lesson_id))
);
