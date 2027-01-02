-- For a fresh install, provision the four isolated logins after regular27
-- 001-016, alert-candidates.sql and the original Process 2 schemas. Run this file
-- followed by product-roles.sql, alert-roles.sql and reliability-roles.sql with the Discord login in place.
-- No sequences or user-defined functions are used. Advisory locks use the
-- standard pg_catalog functions on the worker's own database connection.
GRANT USAGE ON SCHEMA regular27
  TO regular27_billing, regular27_lms, regular27_cards, regular27_notices;

GRANT SELECT (singleton, roster_imported_at, roster_file)
  ON regular27.intake TO regular27_billing, regular27_lms, regular27_cards, regular27_notices;

-- Even a SELECT ... FOR SHARE/UPDATE requires UPDATE on a column of each
-- locked relation. Use the constrained singleton and generated payment flag
-- where possible. A student's key is referenced by their registration.
GRANT UPDATE (singleton) ON regular27.intake TO regular27_billing, regular27_cards;
GRANT UPDATE (external_paid) ON regular27.registrations TO regular27_cards, regular27_notices;
GRANT UPDATE (student_key) ON regular27.students TO regular27_cards, regular27_notices;

-- Both billing and LMS read r.* to verify the original purchase. Enumerate
-- the current columns so adding a column does not implicitly grant access.
GRANT SELECT (id, student_key, class_id, class_label, month, mode, source, state,
              tuition, textbook_fee, section, web_quote, evidence, checked_by,
              paid_amount, paid_on, confirmed_at, created_at, notice_phone,
              edit_version, external_paid)
  ON regular27.registrations TO regular27_billing, regular27_lms;
GRANT SELECT (student_key, name, student_phone, guardian_phone, preexisting)
  ON regular27.students TO regular27_billing, regular27_lms;
GRANT SELECT (registration_id, source)
  ON regular27.requests TO regular27_billing, regular27_lms;

-- First invoice, payment lookup and the jobs queued at confirmation.
GRANT UPDATE (state, paid_amount, paid_on, month, confirmed_at)
  ON regular27.registrations TO regular27_billing;
GRANT SELECT (registration_id, account, bill_id, reserved_at, paid_at, phase,
              reason, sent_at, checked_at, next_check, check_token, read_failures),
      INSERT (registration_id, account, bill_id, phase, reason, next_check),
      UPDATE (phase, reason, sent_at, checked_at, next_check, check_token, read_failures, paid_at)
  ON regular27.bills TO regular27_billing;
GRANT INSERT (registration_id) ON regular27.roster_jobs TO regular27_billing;
GRANT SELECT (registration_id), INSERT (registration_id, tenant_id, state, issue)
  ON regular27.lms_jobs TO regular27_billing;
GRANT SELECT (registration_id, lecture_id), INSERT (registration_id, lecture_id, first_lesson_id)
  ON regular27.lms_grants TO regular27_billing;

-- LMS verifies payment and the latest audited identity before enrollment.
GRANT SELECT (registration_id, account, bill_id, reserved_at, paid_at, phase)
  ON regular27.bills TO regular27_lms;
GRANT SELECT (registration_id, version, new_data)
  ON regular27.admin_edits TO regular27_lms;
GRANT SELECT (registration_id, state, tenant_id, student_id, creation_attempted, linked_at,
              next_try, attempts, lease, lease_until, issue, finished_at, manual_access),
      UPDATE (state, student_id, creation_attempted, linked_at, next_try, attempts,
              lease, lease_until, issue, finished_at)
  ON regular27.lms_jobs TO regular27_lms;
GRANT SELECT (registration_id, lecture_id, first_lesson_id, lesson_ids, state),
      UPDATE (lesson_ids, state, verified_at)
  ON regular27.lms_grants TO regular27_lms;

-- Coordinate account creation with both earlier purchase paths in this DB.
-- The LMS worker can refresh encrypted state, but cannot reset its seed.
GRANT USAGE ON SCHEMA daechion_orders, daechion_automation TO regular27_lms;
GRANT SELECT (phone) ON daechion_orders.phone_claims TO regular27_lms;
GRANT SELECT (phone) ON daechion_automation.identity_phone_claims TO regular27_lms;
GRANT SELECT (tenant_id, seed_fingerprint, state_ciphertext, revision, updated_at),
      INSERT (tenant_id, seed_fingerprint, state_ciphertext),
      UPDATE (state_ciphertext, revision, updated_at)
  ON daechion_automation.browser_sessions TO regular27_lms;

-- Student card checks only persist matching and shipping status.
GRANT SELECT (offer) ON regular27.intake TO regular27_cards;
GRANT SELECT (registration_id, status, shipping) ON regular27.card_board TO regular27_cards;
GRANT SELECT (id, student_key, class_id, class_label, mode)
  ON regular27.registrations TO regular27_cards;
GRANT SELECT (student_key, name, student_phone, guardian_phone)
  ON regular27.students TO regular27_cards;
GRANT SELECT (registration_id, status, shipping, reason),
      INSERT (registration_id, status, shipping, reason),
      UPDATE (status, shipping, reason, checked_at)
  ON regular27.card_checks TO regular27_cards;
GRANT SELECT (singleton), UPDATE (failed) ON regular27.card_sync TO regular27_cards;

-- Welcome and student-requested reissue share a sender. It may only mint an
-- initial link and invalidate stale sessions. The web service activates a
-- replacement. last_check supplies the row-lock privilege for reissue.
GRANT SELECT (registration_id, student_key, confirmed_at)
  ON regular27.discord_eligible TO regular27_notices;
GRANT SELECT (id, mode, class_label, source, web_quote, notice_phone)
  ON regular27.registrations TO regular27_notices;
GRANT SELECT (student_key, name, student_phone)
  ON regular27.students TO regular27_notices;
GRANT SELECT (registration_id, generation, state, discord_id, token_hash, expires_at),
      INSERT (registration_id, token_hash), UPDATE (last_check)
  ON regular27.discord_links TO regular27_notices;
GRANT SELECT (registration_id, expires_at), DELETE
  ON regular27.discord_sessions TO regular27_notices;
GRANT SELECT (receipt_id, state, message_id),
      INSERT (registration_id, receipt_id, state),
      UPDATE (state, finished_at, message_id, reason)
  ON regular27.welcome_messages TO regular27_notices;
GRANT SELECT (receipt_id, registration_id, generation, recipient_hash, token_hash,
              requested_at, state, reserved_at, message_id),
      UPDATE (state, reserved_at, expires_at, finished_at, message_id, token_hash)
  ON regular27.discord_reissues TO regular27_notices;
