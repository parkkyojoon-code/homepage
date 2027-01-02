-- A polling timestamp is not the time an incident started. Keep the onset
-- through retries, and rotate it only when a new incident actually begins.
ALTER TABLE regular27.card_checks ADD COLUMN alert_since timestamptz;
ALTER TABLE regular27.discord_links ADD COLUMN alert_since timestamptz,
  ADD COLUMN invite_started_at timestamptz, ADD COLUMN check_started_at timestamptz;
ALTER TABLE regular27.bills ADD COLUMN alert_since timestamptz;
ALTER TABLE regular27.lms_jobs ADD COLUMN alert_since timestamptz;
ALTER TABLE regular27.roster_jobs ADD COLUMN alert_since timestamptz;

-- Legacy observations retain their original cutoffs. Never replay completed
-- messages on upgrade. No personal data is copied to the incident clock.
UPDATE regular27.discord_links SET invite_started_at=coalesce(last_check,next_try,bound_at)
  WHERE state='invite' AND invite_requested AND (invite_until IS NULL OR invite_until<=now());

CREATE FUNCTION regular27.track_incident() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE
  previous text;
  current_problem text;
BEGIN
  IF TG_TABLE_NAME='card_checks' THEN
    previous:=OLD.reason;
    current_problem:=NEW.reason;
  ELSIF TG_TABLE_NAME='discord_links' THEN
    previous:=CASE WHEN OLD.state='review' THEN OLD.issue END;
    current_problem:=CASE WHEN NEW.state='review' THEN NEW.issue END;
    -- The first binding, a later recheck and invitation handoff are distinct
    -- waits. Refresh clicks and repeated leases must not reset the timer.
    IF NEW.state IN ('checking','creating') OR
       (NEW.state IN ('invite','rules') AND NEW.failures>0) THEN
      IF OLD.check_started_at IS NULL THEN
        NEW.check_started_at:=CASE WHEN COALESCE(OLD.state,'issued')='issued'
          THEN coalesce(NEW.bound_at,clock_timestamp()) ELSE clock_timestamp() END;
      END IF;
    ELSE
      NEW.check_started_at:=NULL;
    END IF;
    IF NEW.state<>'invite' OR NEW.invite_until>clock_timestamp() OR
       (NEW.generation IS DISTINCT FROM OLD.generation AND NOT NEW.invite_requested AND NEW.lease IS NULL) THEN
      NEW.invite_started_at:=NULL;
    ELSIF OLD.invite_started_at IS NULL AND (NEW.invite_requested OR
      (OLD.state='checking' AND OLD.invite_requested AND NEW.lease IS NOT NULL)) THEN
      NEW.invite_started_at:=clock_timestamp();
    END IF;
  ELSIF TG_TABLE_NAME='bills' THEN
    previous:=CASE WHEN OLD.phase='review' OR OLD.reason='account' THEN OLD.reason
      WHEN OLD.read_failures>=3 THEN 'read_failed' END;
    current_problem:=CASE WHEN NEW.phase='review' OR NEW.reason='account' THEN NEW.reason
      WHEN NEW.read_failures>=3 THEN 'read_failed' END;
  ELSIF TG_TABLE_NAME='lms_jobs' THEN
    previous:=CASE WHEN OLD.state='review' OR (OLD.state='running' AND OLD.attempts>5) THEN OLD.issue END;
    current_problem:=CASE WHEN NEW.state='review' OR (NEW.state='running' AND NEW.attempts>5) THEN NEW.issue END;
  ELSIF TG_TABLE_NAME='roster_jobs' THEN
    previous:=CASE WHEN OLD.state IN ('pending','review') THEN OLD.state END;
    current_problem:=CASE WHEN NEW.state IN ('pending','review') THEN NEW.state END;
  END IF;
  IF current_problem IS DISTINCT FROM previous THEN
    NEW.alert_since:=CASE WHEN current_problem IS NOT NULL THEN clock_timestamp() END;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER incident BEFORE INSERT OR UPDATE ON regular27.card_checks
  FOR EACH ROW EXECUTE FUNCTION regular27.track_incident();
CREATE TRIGGER incident BEFORE INSERT OR UPDATE ON regular27.discord_links
  FOR EACH ROW EXECUTE FUNCTION regular27.track_incident();
CREATE TRIGGER incident BEFORE INSERT OR UPDATE ON regular27.lms_jobs
  FOR EACH ROW EXECUTE FUNCTION regular27.track_incident();
CREATE TRIGGER incident BEFORE INSERT OR UPDATE ON regular27.roster_jobs
  FOR EACH ROW EXECUTE FUNCTION regular27.track_incident();
CREATE TRIGGER incident BEFORE INSERT OR UPDATE ON regular27.bills
  FOR EACH ROW EXECUTE FUNCTION regular27.track_incident();
