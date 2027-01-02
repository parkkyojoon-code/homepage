-- Run after 011 and alert-candidates.sql in the same transaction.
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
