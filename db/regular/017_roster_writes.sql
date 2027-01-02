-- Stop the old roster worker before rollout. Old unconfirmed jobs (including
-- manually requeued jobs at attempts=0) have no trustworthy write history.
ALTER TABLE regular27.roster_jobs ADD COLUMN write_started boolean NOT NULL DEFAULT false;
UPDATE regular27.roster_jobs SET write_started=true WHERE state<>'synced';
