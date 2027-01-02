-- Null preserves the distinction between historical grants and a checked,
-- empty first video collection. A material alone cannot verify video access.
ALTER TABLE regular27.lms_grants
  ADD COLUMN first_video_verified boolean,
  ADD CONSTRAINT regular_first_video_checked_after_grant
    CHECK (first_video_verified IS NULL OR state='done');
