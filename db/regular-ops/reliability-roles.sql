-- Upgrade the existing roles together with 012-016. No new login is needed.
GRANT SELECT (first_video_verified), UPDATE (first_video_verified) ON regular27.lms_grants TO regular27_lms;
GRANT SELECT (alert_since) ON regular27.lms_jobs TO regular27_lms;
GRANT SELECT (alert_since) ON regular27.bills TO regular27_billing;
GRANT SELECT (registration_id) ON regular27.roster_jobs TO regular27_billing;
GRANT SELECT(request_key,registration_id,bill_id,requested_at,state,check_token,lease_until,finished_at),
  UPDATE(state,check_token,lease_until,finished_at)
  ON regular27.bill_closures TO regular27_billing;
