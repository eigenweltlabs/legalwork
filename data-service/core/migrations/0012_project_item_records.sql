-- A project's notes, Tabular Reviews and their earlier runs as Back Office records
-- (template 12; LegalWork docs/back-office.md). Structure only: the firm's code
-- writes the records, because they enter the signed history.
--
-- * The container: a `notes`, `reviews` or `reviewRuns` record is in its
--   project's container, as tasks and calendar entries are (0011), and as
--   backOfficeRecordContainer says (contract/back-office.ts). The function is
--   0011's with the three types added to its list; nothing else changes.
--
-- The index version stays 3: no record of these types exists before this
-- release (a firm's model gets them with template 12), so no row's container
-- changes and nothing is read again.
--
-- Going back: run 0011's back_office_index_container definition again. Records of
-- these types are then indexed in `core` at their next write.

CREATE OR REPLACE FUNCTION public.back_office_index_container(object_id text, id uuid, data jsonb) RETURNS text
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$ SELECT CASE
      WHEN object_id = 'projects' THEN 'project:' || id::text
      WHEN object_id IN ('tasks', 'calendarEntries', 'notes', 'reviews', 'reviewRuns') AND jsonb_typeof(data->'values'->'project') = 'string'
        AND lower(data->'values'->>'project') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN 'project:' || lower(data->'values'->>'project')
      ELSE 'core' END $$;
REVOKE ALL ON FUNCTION public.back_office_index_container(text, uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.back_office_index_container(text, uuid, jsonb) TO legalwork_tenant;
GRANT EXECUTE ON FUNCTION public.back_office_index_container(text, uuid, jsonb) TO legalwork_service;
