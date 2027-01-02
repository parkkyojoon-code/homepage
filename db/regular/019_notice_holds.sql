-- A staff member can now hold the very first notice before a link exists.
-- Keep the existing pause filter on discord_eligible, including for old links.
ALTER TABLE regular27.discord_pauses
  DROP CONSTRAINT discord_pauses_registration_id_fkey,
  ADD CONSTRAINT notice_hold_registration FOREIGN KEY(registration_id)
    REFERENCES regular27.registrations(id);
