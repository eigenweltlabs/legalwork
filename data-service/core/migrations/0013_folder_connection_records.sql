-- A project's folder connections as Back Office records (template 13; LegalWork
-- docs/back-office.md). Structure only: the firm's code writes the records,
-- because they enter the signed history.
--
-- * The container: a `folderConnections` record is in its project's container,
--   as notes and Tabular Reviews are (0012), and as backOfficeRecordContainer
--   says (contract/back-office.ts). The function is 0012's with the type added
--   to its list; nothing else changes.
--
-- The index version stays 3: no record of this type exists before this release
-- (a firm's model gets it with template 13), so no row's container changes and
-- nothing is read again.
--
-- Going back: run 0012's back_office_index_container definition again. Records
-- of this type are then indexed in `core` at their next write.

CREATE OR REPLACE FUNCTION public.back_office_index_container(object_id text, id uuid, data jsonb) RETURNS text
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$ SELECT CASE
      WHEN object_id = 'projects' THEN 'project:' || id::text
      WHEN object_id IN ('tasks', 'calendarEntries', 'notes', 'reviews', 'reviewRuns', 'folderConnections') AND jsonb_typeof(data->'values'->'project') = 'string'
        AND lower(data->'values'->>'project') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN 'project:' || lower(data->'values'->>'project')
      ELSE 'core' END $$;
REVOKE ALL ON FUNCTION public.back_office_index_container(text, uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.back_office_index_container(text, uuid, jsonb) TO legalwork_tenant;
GRANT EXECUTE ON FUNCTION public.back_office_index_container(text, uuid, jsonb) TO legalwork_service;
