-- Tasks (and later calendar entries) as Back Office records (LegalWork
-- docs/back-office.md, "Tasks and calendar entries"). Structure only: the
-- firm's code fills the records, because they enter the signed history.
--
-- * The container: a `tasks` or `calendarEntries` record is in
--   `project:<lower(values.project)>` when that value is a UUID (either case),
--   else in `core`, as backOfficeRecordContainer says (contract/back-office.ts).
-- * Moves: when a record's container changes, back_office_container_moves keeps
--   the container it left, at the write (the record's seq). Protocol 2 sends its
--   removal to a reader of the old container who cannot hold or read it where it
--   is now (sync-containers.ts), and the poke names the old container beside the
--   new one. A projects change still names `core` too (0009).
-- * back_office_backfills: one row per firm and backfill that has run (the tasks
--   of intake_tasks as records, at template 10).
-- * Tasks filed as records have no intake_tasks row: their notes and attachments
--   are tied to the task record instead. The foreign keys to intake_tasks go;
--   the plain indexes stay; the tenant policies accept either parent. No row
--   is deleted and no table is dropped.
--
-- The index version stays 3: no task or calendar record exists before this
-- release, so no row's container changes and nothing is read again.
--
-- Going back: the previous version ignores the new tables and keeps working
-- with these functions, but places a task or calendar record in `core` once
-- 0010's back_office_index_records is back. To remove the change: run 0010's
-- back_office_index_records definition again, drop the trigger
-- back_office_container_moves_poke, the functions
-- back_office_container_move_poke() and back_office_index_container(text, uuid, jsonb),
-- the tables back_office_container_moves and back_office_backfills, run
-- 0000's tenant_isolation policies of intake_attachments and intake_task_notes
-- again, and, once no notes or attachments of record-only tasks are left, add
-- the two foreign keys back (0000_init.sql).

CREATE OR REPLACE FUNCTION public.back_office_index_container(object_id text, id uuid, data jsonb) RETURNS text
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$ SELECT CASE
      WHEN object_id = 'projects' THEN 'project:' || id::text
      WHEN object_id IN ('tasks', 'calendarEntries') AND jsonb_typeof(data->'values'->'project') = 'string'
        AND lower(data->'values'->>'project') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        THEN 'project:' || lower(data->'values'->>'project')
      ELSE 'core' END $$;
REVOKE ALL ON FUNCTION public.back_office_index_container(text, uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.back_office_index_container(text, uuid, jsonb) TO legalwork_tenant;
GRANT EXECUTE ON FUNCTION public.back_office_index_container(text, uuid, jsonb) TO legalwork_service;

-- The container a record left, at the write that moved it.
CREATE TABLE IF NOT EXISTS public.back_office_container_moves (
    org_id text NOT NULL,
    record_id uuid NOT NULL,
    seq bigint NOT NULL,
    from_container text NOT NULL,
    PRIMARY KEY (org_id, record_id, seq),
    FOREIGN KEY (org_id, record_id) REFERENCES public.back_office_records(org_id, id) ON UPDATE CASCADE ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS back_office_container_moves_from ON public.back_office_container_moves USING btree (org_id, from_container, seq);

-- A backfill that has run for a firm (`name`, e.g. `tasks`).
CREATE TABLE IF NOT EXISTS public.back_office_backfills (
    org_id text NOT NULL,
    name text NOT NULL,
    done_at timestamp with time zone NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, name)
);

-- As 0010's, with the container of project content, and a move kept before the rows are replaced.
CREATE OR REPLACE FUNCTION public.back_office_index_records(firm text, ids uuid[]) RETURNS void
    LANGUAGE sql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  INSERT INTO public.back_office_container_moves (org_id, record_id, seq, from_container)
    SELECT i.org_id, i.record_id, r.seq, i.container FROM public.back_office_record_index i
      JOIN public.back_office_records r ON r.org_id = i.org_id AND r.id = i.record_id
    WHERE i.org_id = firm AND i.record_id = ANY (COALESCE(ids, ARRAY(SELECT id FROM public.back_office_records WHERE org_id = firm)))
      AND i.container <> public.back_office_index_container(r.object_id, r.id, r.data)
    ON CONFLICT DO NOTHING;
  DELETE FROM public.back_office_record_relations WHERE org_id = firm AND record_id = ANY (COALESCE(ids, ARRAY(SELECT id FROM public.back_office_records WHERE org_id = firm)));
  DELETE FROM public.back_office_record_access WHERE org_id = firm AND record_id = ANY (COALESCE(ids, ARRAY(SELECT id FROM public.back_office_records WHERE org_id = firm)));
  DELETE FROM public.back_office_record_index WHERE org_id = firm AND record_id = ANY (COALESCE(ids, ARRAY(SELECT id FROM public.back_office_records WHERE org_id = firm)));
  -- The container as backOfficeRecordContainer says (contract/back-office.ts).
  INSERT INTO public.back_office_record_index (org_id, record_id, object_id, owner_id, container, created_at, updated_at, archived_at, follows, sync_seq, matter, name_value)
    SELECT r.org_id, r.id, r.object_id, r.data->>'ownerId', public.back_office_index_container(r.object_id, r.id, r.data),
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

-- A move names the container left, as back_office_container_poke names the one entered (0009).
CREATE OR REPLACE FUNCTION public.back_office_container_move_poke() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE firm text; named jsonb;
BEGIN
  FOR firm IN SELECT DISTINCT org_id FROM changed LOOP
    SELECT CASE WHEN count(DISTINCT from_container) > 100 THEN NULL ELSE jsonb_agg(DISTINCT CASE WHEN from_container = 'core' THEN from_container
        ELSE substr(encode(sha256(convert_to(from_container, 'UTF8')), 'hex'), 1, 16) END) END
      INTO named FROM changed WHERE org_id = firm;
    PERFORM pg_notify('eigenwelt_sync', json_build_object('org', firm, 'kind', 'backOffice', 'containers', named)::text);
  END LOOP;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS back_office_container_moves_poke ON public.back_office_container_moves;
CREATE TRIGGER back_office_container_moves_poke AFTER INSERT ON public.back_office_container_moves
  REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION public.back_office_container_move_poke();
REVOKE ALL ON FUNCTION public.back_office_container_move_poke() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.back_office_container_move_poke() TO legalwork_tenant;
GRANT EXECUTE ON FUNCTION public.back_office_container_move_poke() TO legalwork_service;

-- Notes and attachments of a task record without an intake_tasks row.
ALTER TABLE public.intake_task_notes DROP CONSTRAINT IF EXISTS intake_task_notes_task_id_intake_tasks_id_fk;
ALTER TABLE public.intake_attachments DROP CONSTRAINT IF EXISTS intake_attachments_task_id_intake_tasks_id_fk;
DROP POLICY IF EXISTS tenant_isolation ON public.intake_attachments;
CREATE POLICY tenant_isolation ON public.intake_attachments TO legalwork_tenant
  USING (EXISTS (SELECT 1 FROM public.intake_tasks parent WHERE parent.id = intake_attachments.task_id AND parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))
    OR EXISTS (SELECT 1 FROM public.back_office_records parent WHERE parent.id = intake_attachments.task_id AND parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)))
  WITH CHECK (EXISTS (SELECT 1 FROM public.intake_tasks parent WHERE parent.id = intake_attachments.task_id AND parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))
    OR EXISTS (SELECT 1 FROM public.back_office_records parent WHERE parent.id = intake_attachments.task_id AND parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));
DROP POLICY IF EXISTS tenant_isolation ON public.intake_task_notes;
CREATE POLICY tenant_isolation ON public.intake_task_notes TO legalwork_tenant
  USING (org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text) AND (
    EXISTS (SELECT 1 FROM public.intake_tasks parent WHERE parent.id = intake_task_notes.task_id AND parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))
    OR EXISTS (SELECT 1 FROM public.back_office_records parent WHERE parent.id = intake_task_notes.task_id AND parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))))
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text) AND (
    EXISTS (SELECT 1 FROM public.intake_tasks parent WHERE parent.id = intake_task_notes.task_id AND parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))
    OR EXISTS (SELECT 1 FROM public.back_office_records parent WHERE parent.id = intake_task_notes.task_id AND parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))));

-- --- Row security and grants, as for every firm-data table ---

ALTER TABLE public.back_office_container_moves ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY public.back_office_container_moves FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS service_access ON public.back_office_container_moves;
CREATE POLICY service_access ON public.back_office_container_moves TO legalwork_service USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS tenant_isolation ON public.back_office_container_moves;
CREATE POLICY tenant_isolation ON public.back_office_container_moves TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.back_office_container_moves TO legalwork_tenant;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.back_office_container_moves TO legalwork_service;

ALTER TABLE public.back_office_backfills ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY public.back_office_backfills FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS service_access ON public.back_office_backfills;
CREATE POLICY service_access ON public.back_office_backfills TO legalwork_service USING (true) WITH CHECK (true);
DROP POLICY IF EXISTS tenant_isolation ON public.back_office_backfills;
CREATE POLICY tenant_isolation ON public.back_office_backfills TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.back_office_backfills TO legalwork_tenant;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.back_office_backfills TO legalwork_service;
