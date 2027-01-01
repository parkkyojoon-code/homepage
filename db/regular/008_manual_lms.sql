-- One-time upgrade for explicitly account-only staff registrations. Existing
-- jobs keep their original automatic plan, even if an old job is retried.
DO $migration$
DECLARE finished_constraint name;
BEGIN
  -- The unnamed 003 check constraining finished_at can be numbered differently.
  SELECT conname INTO STRICT finished_constraint FROM pg_constraint
    WHERE conrelid='regular27.lms_jobs'::regclass AND contype='c'
    AND pg_get_constraintdef(oid) LIKE '%''done''%'
    AND pg_get_constraintdef(oid) LIKE '%finished_at IS NOT NULL%';
  EXECUTE format('ALTER TABLE regular27.lms_jobs DROP CONSTRAINT %I',finished_constraint);
END
$migration$;

ALTER TABLE regular27.lms_jobs
  ADD COLUMN manual_access boolean NOT NULL DEFAULT false,
  DROP CONSTRAINT lms_jobs_state_check,
  ADD CONSTRAINT lms_jobs_state_check CHECK (state IN ('pending','running','review','done','manual')),
  ADD CONSTRAINT lms_jobs_finished_check CHECK ((state IN ('done','manual'))=(finished_at IS NOT NULL)),
  ADD CONSTRAINT lms_jobs_manual_check CHECK (
    (state<>'manual' OR (manual_access AND student_id IS NOT NULL))
    AND (NOT manual_access OR state<>'done')
  );
