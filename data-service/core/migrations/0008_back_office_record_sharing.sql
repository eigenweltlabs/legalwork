-- Back Office access (LegalWork docs/back-office.md, "Access"): a record's
-- sharing is its JSON's `sharing` (entries, each `firm`, `user` or `group` with
-- a role `view`, `edit` or `manage`, and whether it follows its linked records).
-- A record without it is shared as its `access` and `members` say, as before.
-- The index now takes the entries and their roles from `sharing`, and keeps
-- whether a record follows (`back_office_record_index.follows`).
--
-- Index version 2: a firm's index is rebuilt once by its next Back Office
-- transaction (back_office_index_ensure, under its row security and revision
-- lock), as for version 1. No record data is rewritten.
--
-- Going back: the previous version reads nothing of the index and keeps
-- working with these functions; it ignores `follows`. To remove the change,
-- run 0006's two function definitions again, delete back_office_index_state's
-- rows, and drop back_office_record_index.follows.

ALTER TABLE public.back_office_record_index ADD COLUMN follows boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION public.back_office_index_records(firm text, ids uuid[]) RETURNS void
    LANGUAGE sql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  DELETE FROM public.back_office_record_relations WHERE org_id = firm AND (ids IS NULL OR record_id = ANY (ids));
  DELETE FROM public.back_office_record_access WHERE org_id = firm AND (ids IS NULL OR record_id = ANY (ids));
  DELETE FROM public.back_office_record_index WHERE org_id = firm AND (ids IS NULL OR record_id = ANY (ids));
  INSERT INTO public.back_office_record_index (org_id, record_id, object_id, owner_id, container, created_at, updated_at, archived_at, follows)
    SELECT r.org_id, r.id, r.object_id, r.data->>'ownerId', 'core', public.back_office_index_time(r.data->>'createdAt'),
      public.back_office_index_time(r.data->>'updatedAt'), public.back_office_index_time(r.data->>'archivedAt'),
      COALESCE(jsonb_typeof(r.data->'sharing'->'follows') = 'boolean' AND (r.data->'sharing'->>'follows')::boolean, false)
    FROM public.back_office_records r WHERE r.org_id = firm AND (ids IS NULL OR r.id = ANY (ids));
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
    WHERE r.org_id = firm AND (ids IS NULL OR r.id = ANY (ids)) AND jsonb_typeof(t.value) = 'string'
    ON CONFLICT DO NOTHING;
  -- A record with `sharing`: its entries (a firm entry names the firm).
  INSERT INTO public.back_office_record_access (org_id, record_id, kind, principal_id, role)
    SELECT r.org_id, r.id, e.value->>'kind', CASE WHEN e.value->>'kind' = 'firm' THEN r.org_id ELSE e.value->>'id' END, e.value->>'role'
    FROM public.back_office_records r
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.data->'sharing'->'entries') = 'array' THEN r.data->'sharing'->'entries' ELSE '[]'::jsonb END) e
    WHERE r.org_id = firm AND (ids IS NULL OR r.id = ANY (ids)) AND jsonb_typeof(e.value) = 'object'
      AND e.value->>'kind' IN ('user', 'group', 'firm') AND e.value->>'role' IN ('view', 'edit', 'manage')
      AND (e.value->>'kind' = 'firm' OR jsonb_typeof(e.value->'id') = 'string')
    ON CONFLICT DO NOTHING;
  -- Without it, as before: `access: "org"` the firm, each of `members` a person, each with `edit`.
  INSERT INTO public.back_office_record_access (org_id, record_id, kind, principal_id, role)
    SELECT r.org_id, r.id, 'firm', r.org_id, 'edit' FROM public.back_office_records r
    WHERE r.org_id = firm AND (ids IS NULL OR r.id = ANY (ids)) AND NOT r.data ? 'sharing' AND COALESCE(r.data->>'access', 'org') = 'org';
  INSERT INTO public.back_office_record_access (org_id, record_id, kind, principal_id, role)
    SELECT r.org_id, r.id, 'user', m.value #>> '{}', 'edit' FROM public.back_office_records r
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.data->'members') = 'array' THEN r.data->'members' ELSE '[]'::jsonb END) m
    WHERE r.org_id = firm AND (ids IS NULL OR r.id = ANY (ids)) AND NOT r.data ? 'sharing' AND jsonb_typeof(m.value) = 'string'
    ON CONFLICT DO NOTHING;
$$;

CREATE OR REPLACE FUNCTION public.back_office_index_ensure(firm text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.back_office_index_state WHERE org_id = firm AND version = 2) THEN
    PERFORM public.back_office_index_records(firm, NULL);
    INSERT INTO public.back_office_index_state (org_id, version) VALUES (firm, 2)
      ON CONFLICT (org_id) DO UPDATE SET version = EXCLUDED.version;
  END IF;
END $$;
