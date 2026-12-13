-- Back Office sync by container (LegalWork docs/back-office.md, "Containers and
-- protocol 2"). The record index now says which container each record is in
-- (a `projects` record in `project:<its id>`, every other record in `core`, as
-- backOfficeRecordContainer in the contract says) and, as `sync_seq`, the last
-- change a computer has to fetch it for: its own write (`back_office_records.seq`)
-- or a change of who may read it (`back_office_access_changes`, one row per
-- record and change, with who could read it before). Protocol 1 reads none of it.
--
-- Index version 3: a firm's index is rebuilt once by its next Back Office
-- transaction (back_office_index_ensure, under its row security and revision
-- lock), as for versions 1 and 2, and gets a new `epoch`; protocol 2 positions
-- name the epoch, so a rebuilt index (a moved firm too) makes protocol 2
-- computers read their containers once more. No record data is rewritten.
--
-- Pokes: a change of records says which containers changed (`containers`:
-- `core` as such, any other as the first 16 hex digits of the SHA-256 of its
-- name, null for more than 100; a project record's change names `core` too);
-- a cursor-only update of back_office_models adds nothing to that
-- (`containers: []`), a model or views change pokes as before.
--
-- Going back: the previous version ignores sync_seq, epoch, the new table and
-- the `containers` of pokes, and keeps working with these functions. To remove
-- the change: run 0008's two function definitions and 0000's back_office_poke
-- again, drop the triggers back_office_record_index_poke and
-- back_office_record_index_update_poke, the function back_office_container_poke,
-- the table back_office_access_changes, the indexes back_office_record_index_sync
-- and back_office_record_index_container_sync, and the columns
-- back_office_record_index.sync_seq and back_office_index_state.epoch, and
-- delete back_office_index_state's rows.

ALTER TABLE public.back_office_record_index ADD COLUMN IF NOT EXISTS sync_seq bigint NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS back_office_record_index_sync ON public.back_office_record_index USING btree (org_id, sync_seq, record_id);
CREATE INDEX IF NOT EXISTS back_office_record_index_container_sync ON public.back_office_record_index USING btree (org_id, container, sync_seq, record_id);
ALTER TABLE public.back_office_index_state ADD COLUMN IF NOT EXISTS epoch uuid NOT NULL DEFAULT gen_random_uuid();

-- A change of who may read a record, at the change (the firm's cursor), with
-- who could read it before: `{ "others": bool, "users": { "<user id>": bool } }`,
-- a listed user as listed, every other member as `others`.
CREATE TABLE IF NOT EXISTS public.back_office_access_changes (
    org_id text NOT NULL,
    record_id uuid NOT NULL,
    seq bigint NOT NULL,
    readers jsonb NOT NULL,
    PRIMARY KEY (org_id, record_id, seq),
    FOREIGN KEY (org_id, record_id) REFERENCES public.back_office_records(org_id, id) ON UPDATE CASCADE ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS back_office_access_changes_seq ON public.back_office_access_changes USING btree (org_id, seq);

CREATE OR REPLACE FUNCTION public.back_office_index_records(firm text, ids uuid[]) RETURNS void
    LANGUAGE sql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  DELETE FROM public.back_office_record_relations WHERE org_id = firm AND (ids IS NULL OR record_id = ANY (ids));
  DELETE FROM public.back_office_record_access WHERE org_id = firm AND (ids IS NULL OR record_id = ANY (ids));
  DELETE FROM public.back_office_record_index WHERE org_id = firm AND (ids IS NULL OR record_id = ANY (ids));
  -- The container as backOfficeRecordContainer says (contract/back-office.ts).
  INSERT INTO public.back_office_record_index (org_id, record_id, object_id, owner_id, container, created_at, updated_at, archived_at, follows, sync_seq)
    SELECT r.org_id, r.id, r.object_id, r.data->>'ownerId', CASE WHEN r.object_id = 'projects' THEN 'project:' || r.id::text ELSE 'core' END,
      public.back_office_index_time(r.data->>'createdAt'), public.back_office_index_time(r.data->>'updatedAt'), public.back_office_index_time(r.data->>'archivedAt'),
      COALESCE(jsonb_typeof(r.data->'sharing'->'follows') = 'boolean' AND (r.data->'sharing'->>'follows')::boolean, false),
      GREATEST(r.seq, COALESCE((SELECT max(c.seq) FROM public.back_office_access_changes c WHERE c.org_id = r.org_id AND c.record_id = r.id), r.seq))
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
  IF NOT EXISTS (SELECT 1 FROM public.back_office_index_state WHERE org_id = firm AND version = 3) THEN
    PERFORM public.back_office_index_records(firm, NULL);
    INSERT INTO public.back_office_index_state (org_id, version, epoch) VALUES (firm, 3, gen_random_uuid())
      ON CONFLICT (org_id) DO UPDATE SET version = EXCLUDED.version, epoch = EXCLUDED.epoch;
  END IF;
END $$;

-- Which containers changed, once per statement and firm.
CREATE OR REPLACE FUNCTION public.back_office_container_poke() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE firm text; named jsonb;
BEGIN
  FOR firm IN SELECT DISTINCT org_id FROM changed LOOP
    -- A project record's change names the core too: the core's position is where a computer
    -- finds the project containers it may hold now (sync-containers.ts).
    SELECT CASE WHEN count(DISTINCT container) > 100 THEN NULL ELSE jsonb_agg(DISTINCT name) END
      INTO named FROM changed,
        LATERAL unnest(ARRAY[CASE WHEN container = 'core' THEN container ELSE substr(encode(sha256(convert_to(container, 'UTF8')), 'hex'), 1, 16) END]
          || CASE WHEN object_id = 'projects' THEN ARRAY['core'] ELSE ARRAY[]::text[] END) AS name
      WHERE org_id = firm;
    PERFORM pg_notify('eigenwelt_sync', json_build_object('org', firm, 'kind', 'backOffice', 'containers', named)::text);
  END LOOP;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS back_office_record_index_poke ON public.back_office_record_index;
CREATE TRIGGER back_office_record_index_poke AFTER INSERT ON public.back_office_record_index
  REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION public.back_office_container_poke();
DROP TRIGGER IF EXISTS back_office_record_index_update_poke ON public.back_office_record_index;
CREATE TRIGGER back_office_record_index_update_poke AFTER UPDATE ON public.back_office_record_index
  REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION public.back_office_container_poke();

-- The model's row: a change of the model or views pokes as before; the cursor alone names no container.
CREATE OR REPLACE FUNCTION public.back_office_poke() RETURNS trigger
    LANGUAGE plpgsql
    AS $$ BEGIN
  IF TG_OP = 'UPDATE' AND OLD.model IS NOT DISTINCT FROM NEW.model AND OLD.views IS NOT DISTINCT FROM NEW.views THEN
    PERFORM pg_notify('eigenwelt_sync', json_build_object('org',NEW.org_id,'kind','backOffice','containers','[]'::json)::text);
  ELSE
    PERFORM pg_notify('eigenwelt_sync', json_build_object('org',NEW.org_id,'kind','backOffice')::text);
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION public.back_office_container_poke() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.back_office_container_poke() TO legalwork_tenant;
GRANT EXECUTE ON FUNCTION public.back_office_container_poke() TO legalwork_service;

-- --- Row security and grants, as for every firm-data table ---

ALTER TABLE public.back_office_access_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY public.back_office_access_changes FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS service_access ON public.back_office_access_changes;
CREATE POLICY service_access ON public.back_office_access_changes TO legalwork_service USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS tenant_isolation ON public.back_office_access_changes;
CREATE POLICY tenant_isolation ON public.back_office_access_changes TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.back_office_access_changes TO legalwork_tenant;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.back_office_access_changes TO legalwork_service;
