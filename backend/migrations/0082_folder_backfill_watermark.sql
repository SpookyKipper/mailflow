-- What the last completed backfill walked in this folder, so the next walk can skip it.
--
-- A backfill fills in UIDs the ordinary sync never inserted. It is the heaviest thing MailFlow
-- asks a mail server to do, and a walk of every folder used to pay a fresh login and a SELECT
-- per folder just to discover there was nothing to do.
--
-- UIDs are never reused, so if the server still reports the UIDNEXT and UIDVALIDITY that a
-- completed backfill walked, every message the folder holds is already cached: an arrival moves
-- UIDNEXT, and a mailbox rebuilt on the server changes UIDVALIDITY. An expunge only removes UIDs,
-- which the ordinary sync and the folder integrity check handle without a backfill.
--
-- The comparison's other half is the folder status monitor's fresh STATUS, in server_uid_next and
-- server_uid_validity (0051). backfill_completed_at is what makes that observation comparable: a
-- STATUS taken BEFORE this walk finished describes a folder state the walk had not covered, so it
-- cannot be used to skip it.
--
-- Written only by a pass that ended with nothing left to fetch; any failure, abandoned batch or
-- UIDVALIDITY change leaves it alone, and the integrity check remains the arbiter of whether the
-- cache is really complete (matching counts are not proof, so this is a hint about arrivals, not
-- a completeness claim).
ALTER TABLE folders
  ADD COLUMN IF NOT EXISTS backfill_uid_next bigint,
  ADD COLUMN IF NOT EXISTS backfill_uid_validity bigint,
  ADD COLUMN IF NOT EXISTS backfill_completed_at timestamptz;
