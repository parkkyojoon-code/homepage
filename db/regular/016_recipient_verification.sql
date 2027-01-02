-- Saving a number never proves who receives it. Existing assignments also
-- require confirmation before the new sender may use them.
ALTER TABLE regular27.alert_settings
  ADD COLUMN registration_verified boolean NOT NULL DEFAULT false,
  ADD COLUMN error_verified boolean NOT NULL DEFAULT false,
  ADD COLUMN verification_ready boolean NOT NULL DEFAULT false,
  ADD CHECK (NOT registration_verified OR registration_phone IS NOT NULL),
  ADD CHECK (NOT error_verified OR error_phone IS NOT NULL);

CREATE FUNCTION regular27.reset_verification() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.registration_phone IS DISTINCT FROM OLD.registration_phone THEN
    NEW.registration_verified:=false;
  END IF;
  IF NEW.error_phone IS DISTINCT FROM OLD.error_phone THEN
    NEW.error_verified:=false;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER recipient_changed BEFORE UPDATE OF registration_phone,error_phone
  ON regular27.alert_settings FOR EACH ROW EXECUTE FUNCTION regular27.reset_verification();

CREATE TABLE regular27.recipient_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  version uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('registration','error')),
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
  state text NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','sending','sent','unknown','failed','used','expired')),
  verifier text CHECK(length(verifier)=64),
  CHECK ((state IN ('sending','sent','unknown')) = (verifier IS NOT NULL)),
  CHECK (state NOT IN ('sending','sent','unknown') OR expires_at IS NOT NULL)
);
CREATE INDEX recipient_pending ON regular27.recipient_checks(kind,requested_at DESC);
REVOKE ALL ON regular27.recipient_checks FROM PUBLIC;

-- An older sender may still be finishing a rolling deployment. It must
-- never reserve a message for an unverified destination.
CREATE FUNCTION regular27.require_verified_recipient() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF NEW.state='sending' AND NOT EXISTS (
    SELECT 1 FROM regular27.alert_settings WHERE singleton AND
      CASE WHEN NEW.kind='registration' THEN registration_verified ELSE error_verified END
  ) THEN
    RAISE EXCEPTION 'RECIPIENT_VERIFICATION_REQUIRED';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER verified_recipient BEFORE INSERT ON regular27.alert_deliveries
  FOR EACH ROW EXECUTE FUNCTION regular27.require_verified_recipient();
