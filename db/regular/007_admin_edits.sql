-- Run once inside a transaction, before upgrading web and workers together.
-- Only the onsite constraint from 001 restricts mode. Its generated name can
-- differ between databases, so require a single exact structural match.
DO $migration$
DECLARE onsite_check name;
BEGIN
  SELECT conname INTO STRICT onsite_check FROM pg_constraint
    WHERE conrelid='regular27.registrations'::regclass AND contype='c'
    AND pg_get_constraintdef(oid) LIKE '%''onsite''%'
    AND pg_get_constraintdef(oid) LIKE '%''offline''%'
    AND pg_get_constraintdef(oid) LIKE '%textbook_fee%'
    AND pg_get_constraintdef(oid) LIKE '%checked_by%';
  EXECUTE format('ALTER TABLE regular27.registrations DROP CONSTRAINT %I', onsite_check);
END
$migration$;

ALTER TABLE regular27.registrations
  ADD COLUMN notice_phone text CHECK (notice_phone ~ '^010[0-9]{8}$'),
  ADD COLUMN edit_version integer NOT NULL DEFAULT 0 CHECK (edit_version>=0),
  ADD CONSTRAINT onsite_confirmation CHECK (source <> 'onsite' OR (
    state='confirmed' AND textbook_fee=0 AND evidence IS NOT NULL
    AND evidence ? 'kind' AND evidence ? 'reference' AND NULLIF(btrim(checked_by),'') IS NOT NULL
    AND ((evidence->>'kind'='roster' AND paid_amount IS NULL)
      OR (evidence->>'kind'='receipt' AND paid_amount IS NOT NULL))
    AND (mode='offline' OR (mode='online' AND section->>'mode'='online'
      AND section ?& ARRAY['lectureId','lessonId','tenantId','classId','mode']
      AND section->>'classId'=class_id) IS TRUE)));
ALTER TABLE regular27.roster_jobs ADD COLUMN previous_entry jsonb
  CHECK (jsonb_typeof(previous_entry)='object');

-- Separate evidence for corrections. No change to any original web quote, bill,
-- or payment authorization. Workers cannot read the general edit history.
CREATE TABLE regular27.admin_edits (
  request_key uuid PRIMARY KEY,
  registration_id uuid NOT NULL REFERENCES regular27.registrations,
  version integer NOT NULL CHECK(version>0),
  fingerprint text NOT NULL,
  checked_by text NOT NULL CHECK(length(btrim(checked_by)) BETWEEN 1 AND 40),
  reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 200),
  previous_data jsonb NOT NULL,
  new_data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(registration_id,version)
);

-- 006 renamed the original view. Keep its dependent card and paused-link views.
CREATE OR REPLACE VIEW regular27.confirmed_enrollments AS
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
        AND r.web_quote->'section'=r.section
        AND (r.web_quote->'student'->>'studentPhone'=s.student_phone OR
          EXISTS(SELECT 1 FROM regular27.admin_edits a WHERE a.registration_id=r.id AND a.version=r.edit_version
            AND a.new_data->'student'->>'studentPhone'=s.student_phone))
        AND b.phase='paid' AND b.paid_at IS NOT NULL AND r.paid_amount=r.tuition+r.textbook_fee)
    OR (r.source='onsite' AND b.registration_id IS NULL
        AND r.evidence->>'kind' IN ('roster','receipt') AND r.checked_by IS NOT NULL));
