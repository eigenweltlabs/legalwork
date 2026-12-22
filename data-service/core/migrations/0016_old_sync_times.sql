-- When a change of who may read a record was made (LegalWork docs/back-office.md, "LegalWork before
-- records"). The task sync of those versions asks for what changed since a time, and a task a member
-- gained or lost since has to be in the answer, although the task itself was not written.
--
-- The rows there get the time of this migration: such a computer reads those tasks once more.
--
-- Going back: code before this migration does not read or write the column (it has a default).
-- To remove it, drop back_office_access_changes.recorded_at.

ALTER TABLE public.back_office_access_changes ADD COLUMN recorded_at timestamptz NOT NULL DEFAULT now();
