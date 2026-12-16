-- One Back Office record's history reads that record's revisions, not the
-- firm's whole chain (docs/back-office-revisions.md, "What a history read
-- verifies"). The entity key is already stored in plain text in each entry's
-- signed proof (an unkeyed SHA-256 of firm, kind and id); this indexes it.
-- No new column, no backfill: existing entries are indexed as they are.
--
-- Locking: CREATE INDEX takes a SHARE lock on back_office_revision_entries
-- for the time it builds (Back Office writes wait, reads go on). A firm's
-- data service holds one firm's entries and builds this in well under a
-- second. Eigenwelt's platform makes the same change in its own migration;
-- to build it there without blocking writes, run first, outside a
-- transaction:
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS back_office_revision_entries_entity
--     ON public.back_office_revision_entries (org_id, (proof->>'entityKey'), sequence);
-- and this statement finds it in place.
--
-- Going back: the previous version ignores the index. To remove it:
--   DROP INDEX IF EXISTS public.back_office_revision_entries_entity;
CREATE INDEX IF NOT EXISTS back_office_revision_entries_entity
  ON public.back_office_revision_entries (org_id, (proof->>'entityKey'), sequence);
