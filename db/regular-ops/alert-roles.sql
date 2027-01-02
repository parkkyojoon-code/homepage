-- Run after 016 and alert-candidates.sql in the same transaction.
GRANT SELECT(tag_state,tag_updated_at),UPDATE(tag_state,tag_updated_at)
  ON regular27.lms_jobs TO regular27_lms;
GRANT SELECT ON regular27.alert_candidates TO regular27_notices;
GRANT SELECT(singleton,registration_phone,registration_since,error_phone,error_since),
  UPDATE(worker_seen_at,registration_ready,error_ready)
  ON regular27.alert_settings TO regular27_notices;
GRANT SELECT(registration_id,kind,stage,event_key,receipt_id,state,started_at),
  INSERT(registration_id,kind,stage,event_key,receipt_id,state),
  UPDATE(state,finished_at,message_id)
  ON regular27.alert_deliveries TO regular27_notices;
GRANT SELECT (version,registration_verified,error_verified), UPDATE(verification_ready)
  ON regular27.alert_settings TO regular27_notices;
GRANT SELECT (id,kind,version,requested_at,expires_at,state), UPDATE(state,expires_at,verifier)
  ON regular27.recipient_checks TO regular27_notices;
GRANT SELECT ON regular27.delivery_receipts TO regular27_notices;
GRANT SELECT,INSERT,UPDATE ON regular27.delivery_checks TO regular27_notices;
GRANT SELECT,UPDATE(seen_at,lookup_denied) ON regular27.delivery_monitor TO regular27_notices;
