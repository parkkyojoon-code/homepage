-- Keep intake.offer as the existing Operon row. No data copy, replacement
-- of student records or change to the one-registration-per-student constraint.
CREATE TABLE regular27.products (
  product_id text PRIMARY KEY CHECK (product_id ~ '^p1-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'),
  offer jsonb NOT NULL,
  lock_guard boolean NOT NULL DEFAULT true CHECK (lock_guard),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((jsonb_typeof(offer)='object' AND offer->>'productId'=product_id
    AND offer->>'year'='2027' AND jsonb_typeof(offer->'details')='object'
    AND jsonb_typeof(offer->'webPublished')='boolean'
    AND jsonb_typeof(offer->'sections')='array'
    AND jsonb_typeof(offer->'revision')='string') IS TRUE)
);
REVOKE ALL ON regular27.products FROM PUBLIC;
CREATE UNIQUE INDEX regular_product_revision ON regular27.products ((offer->>'revision'));

-- A paid snapshot remains valid independently of the current catalogue.
-- Preserve the pause filter, previous identity checks and manual receipts.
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
  AND ((r.source='web' AND r.web_quote->>'productId'=coalesce(r.section->>'productId','operon-2027')
        AND (r.web_quote->>'productId'='operon-2027' OR
          (r.web_quote->>'productId' ~ '^p1-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
            AND nullif(btrim(r.section->>'productName'),'') IS NOT NULL))
        AND r.web_quote->'section'=r.section
        AND (r.web_quote->'student'->>'studentPhone'=s.student_phone OR
          EXISTS(SELECT 1 FROM regular27.admin_edits a WHERE a.registration_id=r.id AND a.version=r.edit_version
            AND a.new_data->'student'->>'studentPhone'=s.student_phone))
        AND b.phase='paid' AND b.paid_at IS NOT NULL AND r.paid_amount=r.tuition+r.textbook_fee)
    OR (r.source='onsite' AND b.registration_id IS NULL
        AND r.evidence->>'kind' IN ('roster','receipt','external') AND r.checked_by IS NOT NULL));
