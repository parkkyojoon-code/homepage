-- An external receipt is an explicit staff attestation, not an inferred
-- payment amount. Never use tuition as cash received or invent a receipt date.
ALTER TABLE regular27.registrations
  ADD COLUMN external_paid boolean GENERATED ALWAYS AS (
    source='onsite' AND coalesce(evidence->>'kind'='external',false)
  ) STORED,
  DROP CONSTRAINT onsite_confirmation,
  ADD CONSTRAINT onsite_confirmation CHECK (source <> 'onsite' OR (
    state='confirmed' AND textbook_fee=0 AND evidence IS NOT NULL
    AND evidence ? 'kind' AND evidence ? 'reference' AND NULLIF(btrim(checked_by),'') IS NOT NULL
    AND ((evidence->>'kind' IN ('roster','external') AND paid_amount IS NULL)
      OR (evidence->>'kind'='receipt' AND paid_amount IS NOT NULL))
    AND (mode='offline' OR (mode='online' AND section->>'mode'='online'
      AND section ?& ARRAY['lectureId','lessonId','tenantId','classId','mode']
      AND section->>'classId'=class_id) IS TRUE)));

-- Keep 006's pause filter and the dependent card, Discord and notice views.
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
        AND r.evidence->>'kind' IN ('roster','receipt','external') AND r.checked_by IS NOT NULL));
