-- The Back Office record index (LegalWork docs/back-office.md, "Record
-- index"): what each record's JSON holds about its links, owner, access and
-- dates, as rows. Derived data: back_office_records stays the source, and the
-- signed history, its capture and its commit guard cover only that. Nothing
-- reads the index yet.
--
-- Triggers keep it in the same transaction as every record or model write.
-- A firm's records from before this migration are indexed by the firm's next
-- Back Office transaction (back_office_index_ensure, under its own row
-- security and revision lock); no data is rewritten here.
--
-- Going back: the previous version ignores these tables. To remove them:
--   DROP TABLE IF EXISTS public.back_office_record_relations, public.back_office_record_access,
--     public.back_office_record_index, public.back_office_index_state;
--   DROP FUNCTION IF EXISTS public.back_office_record_indexed(), public.back_office_model_indexed(),
--     public.back_office_index_ensure(text), public.back_office_index_records(text, uuid[]), public.back_office_index_time(text);

-- One row per record. `container`: which copies hold it, `core` (the firm's),
-- `project:<uuid>` or `user:<id>`; every record is `core` for now.
CREATE TABLE public.back_office_record_index (
    org_id text NOT NULL,
    record_id uuid NOT NULL,
    object_id text NOT NULL,
    owner_id text,
    container text NOT NULL,
    created_at timestamp with time zone,
    updated_at timestamp with time zone,
    archived_at timestamp with time zone,
    PRIMARY KEY (org_id, record_id),
    FOREIGN KEY (org_id, record_id) REFERENCES public.back_office_records(org_id, id) ON UPDATE CASCADE ON DELETE CASCADE
);
CREATE INDEX back_office_record_index_object ON public.back_office_record_index USING btree (org_id, object_id);
CREATE INDEX back_office_record_index_owner ON public.back_office_record_index USING btree (org_id, owner_id);
CREATE INDEX back_office_record_index_container ON public.back_office_record_index USING btree (org_id, container);

-- One row per link: a relation field of the record (as the firm's model
-- defines it) naming another record.
CREATE TABLE public.back_office_record_relations (
    org_id text NOT NULL,
    record_id uuid NOT NULL,
    field_id text NOT NULL,
    target_id text NOT NULL,
    PRIMARY KEY (org_id, record_id, field_id, target_id),
    FOREIGN KEY (org_id, record_id) REFERENCES public.back_office_records(org_id, id) ON UPDATE CASCADE ON DELETE CASCADE
);
CREATE INDEX back_office_record_relations_target ON public.back_office_record_relations USING btree (org_id, target_id, field_id);

-- One row per access entry: a person, a group or the whole firm, with a role.
-- Today's `access: "org"` is a `firm` entry, each of `members` a `user` entry,
-- each with `edit`.
CREATE TABLE public.back_office_record_access (
    org_id text NOT NULL,
    record_id uuid NOT NULL,
    kind text NOT NULL,
    principal_id text NOT NULL,
    role text NOT NULL,
    PRIMARY KEY (org_id, record_id, kind, principal_id),
    FOREIGN KEY (org_id, record_id) REFERENCES public.back_office_records(org_id, id) ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT back_office_record_access_kind_check CHECK ((kind = ANY (ARRAY['user'::text, 'group'::text, 'firm'::text]))),
    CONSTRAINT back_office_record_access_role_check CHECK ((role = ANY (ARRAY['view'::text, 'edit'::text, 'manage'::text])))
);
CREATE INDEX back_office_record_access_principal ON public.back_office_record_access USING btree (org_id, kind, principal_id);

-- Which index version a firm's rows were last rebuilt with.
CREATE TABLE public.back_office_index_state (
    org_id text PRIMARY KEY REFERENCES public.data_dir_firms(org_id) ON DELETE CASCADE,
    version integer NOT NULL
);

-- A record's date, or none when its JSON holds no ISO date there. Records
-- come with dates LegalWork checked (day of month included); this only keeps
-- other shapes from failing a write.
CREATE FUNCTION public.back_office_index_time(value text) RETURNS timestamp with time zone
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$ SELECT CASE WHEN value ~ '^[1-9]\d{3}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,9})?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$'
      THEN value::timestamp with time zone END $$;

-- Rewrites the index of a firm's records (all when `ids` is null) from their JSON.
CREATE FUNCTION public.back_office_index_records(firm text, ids uuid[]) RETURNS void
    LANGUAGE sql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  DELETE FROM public.back_office_record_relations WHERE org_id = firm AND (ids IS NULL OR record_id = ANY (ids));
  DELETE FROM public.back_office_record_access WHERE org_id = firm AND (ids IS NULL OR record_id = ANY (ids));
  DELETE FROM public.back_office_record_index WHERE org_id = firm AND (ids IS NULL OR record_id = ANY (ids));
  INSERT INTO public.back_office_record_index (org_id, record_id, object_id, owner_id, container, created_at, updated_at, archived_at)
    SELECT r.org_id, r.id, r.object_id, r.data->>'ownerId', 'core', public.back_office_index_time(r.data->>'createdAt'),
      public.back_office_index_time(r.data->>'updatedAt'), public.back_office_index_time(r.data->>'archivedAt')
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
  INSERT INTO public.back_office_record_access (org_id, record_id, kind, principal_id, role)
    SELECT r.org_id, r.id, 'firm', r.org_id, 'edit' FROM public.back_office_records r
    WHERE r.org_id = firm AND (ids IS NULL OR r.id = ANY (ids)) AND COALESCE(r.data->>'access', 'org') = 'org';
  INSERT INTO public.back_office_record_access (org_id, record_id, kind, principal_id, role)
    SELECT r.org_id, r.id, 'user', m.value #>> '{}', 'edit' FROM public.back_office_records r
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.data->'members') = 'array' THEN r.data->'members' ELSE '[]'::jsonb END) m
    WHERE r.org_id = firm AND (ids IS NULL OR r.id = ANY (ids)) AND jsonb_typeof(m.value) = 'string'
    ON CONFLICT DO NOTHING;
$$;

-- A firm's index from before this version (or from before the index) is rebuilt once.
CREATE FUNCTION public.back_office_index_ensure(firm text) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.back_office_index_state WHERE org_id = firm AND version = 1) THEN
    PERFORM public.back_office_index_records(firm, NULL);
    INSERT INTO public.back_office_index_state (org_id, version) VALUES (firm, 1)
      ON CONFLICT (org_id) DO UPDATE SET version = EXCLUDED.version;
  END IF;
END $$;

CREATE FUNCTION public.back_office_record_indexed() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$ BEGIN
  PERFORM public.back_office_index_records(NEW.org_id, ARRAY[NEW.id]);
  RETURN NULL;
END $$;

-- Which fields are links comes from the model: a changed model re-indexes the firm.
CREATE FUNCTION public.back_office_model_indexed() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$ BEGIN
  PERFORM public.back_office_index_records(NEW.org_id, NULL);
  RETURN NULL;
END $$;

-- A removed record's rows go with it (the foreign keys above).
CREATE TRIGGER back_office_record_index AFTER INSERT OR UPDATE ON public.back_office_records
  FOR EACH ROW EXECUTE FUNCTION public.back_office_record_indexed();
CREATE TRIGGER back_office_model_index AFTER INSERT ON public.back_office_models
  FOR EACH ROW EXECUTE FUNCTION public.back_office_model_indexed();
CREATE TRIGGER back_office_model_index_update AFTER UPDATE OF model ON public.back_office_models
  FOR EACH ROW WHEN (OLD.model IS DISTINCT FROM NEW.model) EXECUTE FUNCTION public.back_office_model_indexed();

REVOKE ALL ON FUNCTION public.back_office_index_time(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.back_office_index_records(text, uuid[]) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.back_office_index_ensure(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.back_office_record_indexed() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.back_office_model_indexed() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.back_office_index_time(text) TO legalwork_tenant;
GRANT EXECUTE ON FUNCTION public.back_office_index_time(text) TO legalwork_service;
GRANT EXECUTE ON FUNCTION public.back_office_index_records(text, uuid[]) TO legalwork_tenant;
GRANT EXECUTE ON FUNCTION public.back_office_index_records(text, uuid[]) TO legalwork_service;
GRANT EXECUTE ON FUNCTION public.back_office_index_ensure(text) TO legalwork_tenant;
GRANT EXECUTE ON FUNCTION public.back_office_index_ensure(text) TO legalwork_service;
GRANT EXECUTE ON FUNCTION public.back_office_record_indexed() TO legalwork_tenant;
GRANT EXECUTE ON FUNCTION public.back_office_record_indexed() TO legalwork_service;
GRANT EXECUTE ON FUNCTION public.back_office_model_indexed() TO legalwork_tenant;
GRANT EXECUTE ON FUNCTION public.back_office_model_indexed() TO legalwork_service;

-- --- Row security and grants, as for every firm-data table ---

ALTER TABLE public.back_office_record_index ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY public.back_office_record_index FORCE ROW LEVEL SECURITY;
ALTER TABLE public.back_office_record_relations ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY public.back_office_record_relations FORCE ROW LEVEL SECURITY;
ALTER TABLE public.back_office_record_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY public.back_office_record_access FORCE ROW LEVEL SECURITY;
ALTER TABLE public.back_office_index_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY public.back_office_index_state FORCE ROW LEVEL SECURITY;

CREATE POLICY service_access ON public.back_office_record_index TO legalwork_service USING (true) WITH CHECK (true);
CREATE POLICY service_access ON public.back_office_record_relations TO legalwork_service USING (true) WITH CHECK (true);
CREATE POLICY service_access ON public.back_office_record_access TO legalwork_service USING (true) WITH CHECK (true);
CREATE POLICY service_access ON public.back_office_index_state TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY tenant_isolation ON public.back_office_record_index TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));
CREATE POLICY tenant_isolation ON public.back_office_record_relations TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));
CREATE POLICY tenant_isolation ON public.back_office_record_access TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));
CREATE POLICY tenant_isolation ON public.back_office_index_state TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.back_office_record_index TO legalwork_tenant;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.back_office_record_index TO legalwork_service;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.back_office_record_relations TO legalwork_tenant;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.back_office_record_relations TO legalwork_service;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.back_office_record_access TO legalwork_tenant;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.back_office_record_access TO legalwork_service;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.back_office_index_state TO legalwork_tenant;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.back_office_index_state TO legalwork_service;
