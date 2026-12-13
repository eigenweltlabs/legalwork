-- The record query (LegalWork docs/back-office.md, "Record query"): one type's
-- records in id order, for POST /api/back-office/query, which reads a type in
-- batches by id and decides most of them from the index alone. Two columns,
-- written from each record's JSON as the others are:
--   `matter`  values.matter when it is a string and not the record's own id
--             (the matter rule of backOfficeRecordRole), else null;
--   `name_value` values.name as stored (jsonb), for the default sort by name
--             (not `name`: back_office_container_poke names its own column so).
-- The index version stays 3: this migration fills the columns of every firm's
-- rows itself (no new epoch, so protocol 2 computers read nothing again);
-- back_office_index_records writes them from now on, a rebuild included.
-- Record data is not rewritten.
--
-- Going back: the previous version ignores the columns and the index, and keeps
-- working with this back_office_index_records. To remove the change: run 0009's
-- back_office_index_records definition again, drop the index
-- back_office_record_index_object_record and the columns
-- back_office_record_index.matter and back_office_record_index.name_value.

ALTER TABLE public.back_office_record_index ADD COLUMN IF NOT EXISTS matter text;
ALTER TABLE public.back_office_record_index ADD COLUMN IF NOT EXISTS name_value jsonb;
CREATE INDEX IF NOT EXISTS back_office_record_index_object_record ON public.back_office_record_index USING btree (org_id, object_id, record_id);

CREATE OR REPLACE FUNCTION public.back_office_index_matter(data jsonb, id uuid) RETURNS text
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$ SELECT CASE WHEN jsonb_typeof(data->'values'->'matter') = 'string' AND data->'values'->>'matter' <> id::text THEN data->'values'->>'matter' END $$;
REVOKE ALL ON FUNCTION public.back_office_index_matter(jsonb, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.back_office_index_matter(jsonb, uuid) TO legalwork_tenant;
GRANT EXECUTE ON FUNCTION public.back_office_index_matter(jsonb, uuid) TO legalwork_service;

-- As 0009's, with `matter` and `name_value`, and the records named as one array (all the firm's
-- when `ids` is null): `ids IS NULL OR id = ANY (ids)` read every row of the firm on each record
-- write, as no index serves it; `id = ANY (...)` uses the primary keys.
CREATE OR REPLACE FUNCTION public.back_office_index_records(firm text, ids uuid[]) RETURNS void
    LANGUAGE sql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  DELETE FROM public.back_office_record_relations WHERE org_id = firm AND record_id = ANY (COALESCE(ids, ARRAY(SELECT id FROM public.back_office_records WHERE org_id = firm)));
  DELETE FROM public.back_office_record_access WHERE org_id = firm AND record_id = ANY (COALESCE(ids, ARRAY(SELECT id FROM public.back_office_records WHERE org_id = firm)));
  DELETE FROM public.back_office_record_index WHERE org_id = firm AND record_id = ANY (COALESCE(ids, ARRAY(SELECT id FROM public.back_office_records WHERE org_id = firm)));
  -- The container as backOfficeRecordContainer says (contract/back-office.ts).
  INSERT INTO public.back_office_record_index (org_id, record_id, object_id, owner_id, container, created_at, updated_at, archived_at, follows, sync_seq, matter, name_value)
    SELECT r.org_id, r.id, r.object_id, r.data->>'ownerId', CASE WHEN r.object_id = 'projects' THEN 'project:' || r.id::text ELSE 'core' END,
      public.back_office_index_time(r.data->>'createdAt'), public.back_office_index_time(r.data->>'updatedAt'), public.back_office_index_time(r.data->>'archivedAt'),
      COALESCE(jsonb_typeof(r.data->'sharing'->'follows') = 'boolean' AND (r.data->'sharing'->>'follows')::boolean, false),
      GREATEST(r.seq, COALESCE((SELECT max(c.seq) FROM public.back_office_access_changes c WHERE c.org_id = r.org_id AND c.record_id = r.id), r.seq)),
      public.back_office_index_matter(r.data, r.id), r.data->'values'->'name'
    FROM public.back_office_records r WHERE r.org_id = firm AND r.id = ANY (COALESCE(ids, ARRAY(SELECT id FROM public.back_office_records WHERE org_id = firm)));
  WITH links AS (
    SELECT o.value->>'id' AS object_id, f.value->>'id' AS field_id FROM public.back_office_models m
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(m.model->'objects') = 'array' THEN m.model->'objects' ELSE '[]'::jsonb END) o
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(o.value->'fields') = 'array' THEN o.value->'fields' ELSE '[]'::jsonb END) f
    WHERE m.org_id = firm AND f.value->>'type' = 'relation')
  INSERT INTO public.back_office_record_relations (org_id, record_id, field_id, target_id)
    SELECT r.org_id, r.id, l.field_id, t.value #>> '{}' FROM public.back_office_records r
      JOIN links l ON l.object_id = r.object_id
      CROSS JOIN LATERAL jsonb_array_elements(CASE jsonb_typeof(r.data->'values'->l.field_id)
        WHEN 'array' THEN r.data->'values'->l.field_id WHEN 'string' THEN jsonb_build_array(r.data->'values'->l.field_id) ELSE '[]'::jsonb END) t
    WHERE r.org_id = firm AND r.id = ANY (COALESCE(ids, ARRAY(SELECT id FROM public.back_office_records WHERE org_id = firm))) AND jsonb_typeof(t.value) = 'string'
    ON CONFLICT DO NOTHING;
  -- A record with `sharing`: its entries (a firm entry names the firm).
  INSERT INTO public.back_office_record_access (org_id, record_id, kind, principal_id, role)
    SELECT r.org_id, r.id, e.value->>'kind', CASE WHEN e.value->>'kind' = 'firm' THEN r.org_id ELSE e.value->>'id' END, e.value->>'role'
    FROM public.back_office_records r
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.data->'sharing'->'entries') = 'array' THEN r.data->'sharing'->'entries' ELSE '[]'::jsonb END) e
    WHERE r.org_id = firm AND r.id = ANY (COALESCE(ids, ARRAY(SELECT id FROM public.back_office_records WHERE org_id = firm))) AND jsonb_typeof(e.value) = 'object'
      AND e.value->>'kind' IN ('user', 'group', 'firm') AND e.value->>'role' IN ('view', 'edit', 'manage')
      AND (e.value->>'kind' = 'firm' OR jsonb_typeof(e.value->'id') = 'string')
    ON CONFLICT DO NOTHING;
  -- Without it, as before: `access: "org"` the firm, each of `members` a person, each with `edit`.
  INSERT INTO public.back_office_record_access (org_id, record_id, kind, principal_id, role)
    SELECT r.org_id, r.id, 'firm', r.org_id, 'edit' FROM public.back_office_records r
    WHERE r.org_id = firm AND r.id = ANY (COALESCE(ids, ARRAY(SELECT id FROM public.back_office_records WHERE org_id = firm))) AND NOT r.data ? 'sharing' AND COALESCE(r.data->>'access', 'org') = 'org';
  INSERT INTO public.back_office_record_access (org_id, record_id, kind, principal_id, role)
    SELECT r.org_id, r.id, 'user', m.value #>> '{}', 'edit' FROM public.back_office_records r
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.data->'members') = 'array' THEN r.data->'members' ELSE '[]'::jsonb END) m
    WHERE r.org_id = firm AND r.id = ANY (COALESCE(ids, ARRAY(SELECT id FROM public.back_office_records WHERE org_id = firm))) AND NOT r.data ? 'sharing' AND jsonb_typeof(m.value) = 'string'
    ON CONFLICT DO NOTHING;
$$;

-- The rows there now, filled once; the update poke stays quiet (no container changed).
ALTER TABLE public.back_office_record_index DISABLE TRIGGER back_office_record_index_update_poke;
UPDATE public.back_office_record_index i SET matter = public.back_office_index_matter(r.data, r.id), name_value = r.data->'values'->'name'
  FROM public.back_office_records r WHERE r.org_id = i.org_id AND r.id = i.record_id;
ALTER TABLE public.back_office_record_index ENABLE TRIGGER back_office_record_index_update_poke;
