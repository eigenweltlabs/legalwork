-- History by type (LegalWork docs/back-office.md, "History"): a project and its
-- content (BACK_OFFICE_HISTORY, contract/back-office.ts) leave the signed
-- history at their next write and keep plain versions instead (reviewRuns:
-- none). Every other type, and every type a firm made, stays signed.
--
-- * back_office_history_mode(firm, object_id): `versions`, `none` or `signed`, as
--   backOfficeHistoryMode says: the type is in the list and is the built-in type
--   of the firm's model (its template at least the type's
--   BACK_OFFICE_BUILT_IN_SINCE, the type there, archived or not: at that
--   template the type under the id is the built-in one).
-- * Release on first write: a plain record's next write appends one signed
--   `history.release` entry (before: the row as signed, after: none) for the
--   record and one for each of its files, and adds its row to
--   back_office_history_releases; a new plain record is released at its insert, with no
--   entry, or by the first file uploaded ahead of it (LegalWork sends a record's files first),
--   which is never signed; a signed type's file is signed whatever comes first.
--   A released record and its files write no signed entries;
--   only a change of its access (`access`, `members`, `sharing`, `ownerId`) does:
--   a `directory` entry `access:<id>`, action `access.change`. A released
--   `versions` record keeps each insert and update in back_office_record_versions.
-- * back_office_history_capture() replaces back_office_revision_capture() on
--   back_office_records and back_office_files only: its first part is the old
--   function's, word for word (the audited transaction checked first), and for a
--   row of a signed type it writes the same pending row. The old function and
--   its triggers on back_office_models and back_office_operations stay.
-- * A release row is written only in an audited transaction for a record of a
--   plain type (one yet to come: its files ahead are of one plain type), never changed, and deleted only once its record is gone or its
--   firm is erased (back_office_history_release_guard). A record cannot change
--   its history mode.
-- * An erased record (back-office/erase.ts) has its row in back_office_erasures, append-only;
--   back_office_erased_record_guard() leaves such a record unchanged by any later update.
--
-- Going back: code before this migration verifies a firm only while it has no
-- release row; once a record is released it fails the firm's projection. Do not
-- run older code once any row was released. To remove the change before that:
-- drop the triggers back_office_history_capture on back_office_records and
-- back_office_files, create 0000's back_office_revision_capture triggers on both
-- again, drop the triggers back_office_history_release_guard, back_office_erasure_guard and
-- back_office_erased_record_guard, the functions back_office_history_capture(),
-- back_office_history_release_guard(), back_office_erasure_guard(),
-- back_office_erased_record_guard() and back_office_history_mode(text, text), and the tables
-- back_office_record_versions, back_office_erasures and back_office_history_releases.

CREATE TABLE public.back_office_history_releases (
    org_id text NOT NULL REFERENCES public.data_dir_firms(org_id) ON DELETE CASCADE,
    record_id uuid NOT NULL,
    PRIMARY KEY (org_id, record_id)
);

CREATE TABLE public.back_office_record_versions (
    org_id text NOT NULL,
    record_id uuid NOT NULL,
    version integer NOT NULL,
    recorded_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    actor jsonb NOT NULL,
    action text NOT NULL,
    data jsonb NOT NULL,
    PRIMARY KEY (org_id, record_id, version),
    FOREIGN KEY (org_id, record_id) REFERENCES public.back_office_records(org_id, id) ON DELETE CASCADE
);

-- A record its owner erased (back-office/erase.ts): written with its `erase:<id>` entry, kept while the
-- firm is, also when the record goes, so that no later write or create brings the record back.
CREATE TABLE public.back_office_erasures (
    org_id text NOT NULL REFERENCES public.data_dir_firms(org_id) ON DELETE CASCADE,
    record_id uuid NOT NULL,
    PRIMARY KEY (org_id, record_id)
);

-- The list is BACK_OFFICE_HISTORY's, the templates BACK_OFFICE_BUILT_IN_SINCE's (contract/back-office.ts): change both together.
CREATE FUNCTION public.back_office_history_mode(firm text, object_id text) RETURNS text
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$ SELECT COALESCE((SELECT h.mode FROM (VALUES ('projects', 'versions', 9), ('tasks', 'versions', 10), ('calendarEntries', 'versions', 11),
        ('notes', 'versions', 12), ('reviews', 'versions', 12), ('reviewRuns', 'none', 12), ('folderConnections', 'versions', 13)) AS h(id, mode, since)
      JOIN public.back_office_models m ON m.org_id = firm
      WHERE h.id = object_id AND jsonb_typeof(m.model->'templateVersion') = 'number' AND (m.model->>'templateVersion')::numeric >= h.since
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(m.model->'objects') = 'array' THEN m.model->'objects' ELSE '[]'::jsonb END) o
          WHERE o.value->>'id' = h.id)), 'signed') $$;

CREATE FUNCTION public.back_office_history_capture() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE previous_row jsonb; next_row jsonb; firm text; target text; kind text; actor_value jsonb;
  mode text; released boolean := false; release_revision integer; parent uuid;
BEGIN
  -- As back_office_revision_capture() (0000), word for word.
  IF TG_OP <> 'INSERT' THEN previous_row := to_jsonb(OLD); END IF;
  IF TG_OP <> 'DELETE' THEN next_row := to_jsonb(NEW); END IF;
  firm := COALESCE(next_row->>'org_id',previous_row->>'org_id');
  -- A deliberate organization deletion crypto-erases its content key through
  -- the FK. Its immutable proof stream remains, without readable payloads.
  IF TG_OP = 'DELETE' AND (NOT EXISTS (SELECT 1 FROM public.data_dir_firms WHERE org_id =firm) OR public.firm_data_erasable(firm)) THEN RETURN OLD; END IF;
  IF current_setting('app.back_office_org',true) IS DISTINCT FROM firm
    OR nullif(current_setting('app.back_office_actor',true),'') IS NULL THEN
    RAISE EXCEPTION 'Back Office changes require an audited transaction';
  END IF;
  IF TG_OP = 'UPDATE' AND previous_row->>'org_id' IS DISTINCT FROM next_row->>'org_id' THEN
    RAISE EXCEPTION 'Back Office records cannot move between organizations';
  END IF;
  IF previous_row IS NOT DISTINCT FROM next_row THEN RETURN NEW; END IF;
  actor_value := current_setting('app.back_office_actor',true)::jsonb;
  IF nullif(current_setting('app.user_id',true),'') IS NOT NULL AND actor_value->>'id' IS DISTINCT FROM current_setting('app.user_id',true) THEN
    RAISE EXCEPTION 'Back Office audit actor differs from the authenticated caller';
  END IF;
  kind := CASE TG_TABLE_NAME WHEN 'back_office_models' THEN 'model' WHEN 'back_office_records' THEN 'record' WHEN 'back_office_files' THEN 'file' ELSE 'proposal' END;
  target := CASE WHEN kind='model' THEN 'model' ELSE COALESCE(next_row->>'id',previous_row->>'id') END;

  -- A record of a plain type, and the files of a released record.
  IF kind = 'record' THEN
    mode := public.back_office_history_mode(firm, COALESCE(next_row, previous_row)->>'object_id');
    IF TG_OP = 'UPDATE' AND public.back_office_history_mode(firm, previous_row->>'object_id') IS DISTINCT FROM mode THEN
      RAISE EXCEPTION 'A record cannot change its history mode.';
    END IF;
    released := EXISTS (SELECT 1 FROM public.back_office_history_releases WHERE org_id = firm AND record_id = target::uuid);
    IF released AND mode = 'signed' THEN RAISE EXCEPTION 'A record cannot change its history mode.'; END IF;
    IF mode <> 'signed' AND (released OR TG_OP <> 'DELETE') THEN
      IF NOT released THEN
        release_revision := COALESCE((COALESCE(previous_row, next_row)->'data'->>'schemaRevision')::integer,(SELECT m.revision FROM public.back_office_models m WHERE m.org_id=firm),0);
        IF TG_OP = 'UPDATE' THEN
          INSERT INTO public.back_office_revision_pending(org_id,transaction_id,entity_type,entity_id,previous_data,next_data,actor,action,model_revision)
            VALUES(firm,txid_current(),'record',target,previous_row-'org_id',NULL,actor_value,'history.release',release_revision);
        END IF;
        -- Its files leave with it, also those signed before a new record came (an upload ahead of its record).
        INSERT INTO public.back_office_revision_pending(org_id,transaction_id,entity_type,entity_id,previous_data,next_data,actor,action,model_revision)
          SELECT firm,txid_current(),'file',f.id::text,to_jsonb(f)-'org_id',NULL,actor_value,'history.release',release_revision
          FROM public.back_office_files f WHERE f.org_id = firm AND f.record_id = target::uuid ORDER BY f.id;
        INSERT INTO public.back_office_history_releases(org_id, record_id) VALUES (firm, target::uuid);
      END IF;
      IF TG_OP = 'UPDATE' AND jsonb_build_object('access',previous_row->'data'->'access','members',previous_row->'data'->'members','sharing',previous_row->'data'->'sharing','ownerId',previous_row->'data'->'ownerId')
          IS DISTINCT FROM jsonb_build_object('access',next_row->'data'->'access','members',next_row->'data'->'members','sharing',next_row->'data'->'sharing','ownerId',next_row->'data'->'ownerId') THEN
        INSERT INTO public.back_office_revision_pending(org_id,transaction_id,entity_type,entity_id,previous_data,next_data,actor,action,model_revision)
          VALUES(firm,txid_current(),'directory','access:'||target,NULL,
            jsonb_build_object('before',jsonb_build_object('access',previous_row->'data'->'access','members',previous_row->'data'->'members','sharing',previous_row->'data'->'sharing','ownerId',previous_row->'data'->'ownerId'),
              'after',jsonb_build_object('access',next_row->'data'->'access','members',next_row->'data'->'members','sharing',next_row->'data'->'sharing','ownerId',next_row->'data'->'ownerId')),
            actor_value,'access.change',COALESCE((next_row->'data'->>'schemaRevision')::integer,(SELECT m.revision FROM public.back_office_models m WHERE m.org_id=firm),0));
      END IF;
      IF mode = 'versions' AND TG_OP <> 'DELETE' THEN
        INSERT INTO public.back_office_record_versions(org_id, record_id, version, actor, action, data)
          VALUES (firm, target::uuid, COALESCE((SELECT max(v.version) FROM public.back_office_record_versions v WHERE v.org_id = firm AND v.record_id = target::uuid), 0) + 1,
            actor_value, COALESCE(nullif(current_setting('app.back_office_action',true),''),kind||'.'||lower(TG_OP)), next_row->'data');
      END IF;
      IF TG_OP='DELETE' THEN RETURN OLD; END IF;
      RETURN NEW;
    END IF;
  ELSIF kind = 'file' THEN
    parent := (COALESCE(next_row, previous_row)->>'record_id')::uuid;
    released := EXISTS (SELECT 1 FROM public.back_office_history_releases WHERE org_id = firm AND record_id = parent);
    -- The first file of a record yet to come (LegalWork sends a record's files first), of a plain type:
    -- never signed; its record leaves the signed history with it, and its insert finds it released.
    IF NOT released AND TG_OP = 'INSERT' AND public.back_office_history_mode(firm, next_row->>'object_id') <> 'signed'
      AND NOT EXISTS (SELECT 1 FROM public.back_office_records r WHERE r.org_id = firm AND r.id = parent)
      AND NOT EXISTS (SELECT 1 FROM public.back_office_files f WHERE f.org_id = firm AND f.record_id = parent AND f.id::text <> target) THEN
      INSERT INTO public.back_office_history_releases(org_id, record_id) VALUES (firm, parent);
      released := true;
    END IF;
    IF released THEN
      -- A signed type's file is signed, whatever came first.
      IF public.back_office_history_mode(firm, COALESCE(next_row, previous_row)->>'object_id') = 'signed'
        AND NOT EXISTS (SELECT 1 FROM public.back_office_records r WHERE r.org_id = firm AND r.id = parent) THEN
        RAISE EXCEPTION 'A record cannot change its history mode.';
      END IF;
      IF TG_OP='DELETE' THEN RETURN OLD; END IF;
      RETURN NEW;
    END IF;
  END IF;

  -- A signed row: as back_office_revision_capture() (0000), word for word.
  INSERT INTO public.back_office_revision_pending(org_id,transaction_id,entity_type,entity_id,previous_data,next_data,actor,action,model_revision)
    VALUES(firm,txid_current(),kind,target,previous_row-'org_id',next_row-'org_id',actor_value,
      COALESCE(nullif(current_setting('app.back_office_action',true),''),kind||'.'||lower(TG_OP)),
      COALESCE((next_row->'data'->>'schemaRevision')::integer,(SELECT revision FROM public.back_office_models WHERE org_id=firm),0));
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

DROP TRIGGER back_office_revision_capture ON public.back_office_records;
CREATE TRIGGER back_office_history_capture AFTER INSERT OR DELETE OR UPDATE ON public.back_office_records FOR EACH ROW EXECUTE FUNCTION public.back_office_history_capture();
DROP TRIGGER back_office_revision_capture ON public.back_office_files;
CREATE TRIGGER back_office_history_capture AFTER INSERT OR DELETE OR UPDATE ON public.back_office_files FOR EACH ROW EXECUTE FUNCTION public.back_office_history_capture();

CREATE FUNCTION public.back_office_history_release_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$ BEGIN
  IF TG_OP = 'INSERT' THEN
    IF current_setting('app.back_office_org',true) IS DISTINCT FROM NEW.org_id
      OR nullif(current_setting('app.back_office_actor',true),'') IS NULL THEN
      RAISE EXCEPTION 'Back Office changes require an audited transaction';
    END IF;
    -- A record yet to come: the type of the files ahead of it, one type.
    IF public.back_office_history_mode(NEW.org_id, COALESCE((SELECT r.object_id FROM public.back_office_records r WHERE r.org_id = NEW.org_id AND r.id = NEW.record_id),
      (SELECT min(f.object_id) FROM public.back_office_files f WHERE f.org_id = NEW.org_id AND f.record_id = NEW.record_id HAVING count(DISTINCT f.object_id) = 1))) = 'signed' THEN
      RAISE EXCEPTION 'Only a record of a type without signed history leaves it';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' AND (NOT EXISTS (SELECT 1 FROM public.back_office_records r WHERE r.org_id = OLD.org_id AND r.id = OLD.record_id)
    OR NOT EXISTS (SELECT 1 FROM public.data_dir_firms WHERE org_id = OLD.org_id) OR public.firm_data_erasable(OLD.org_id)) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'Back Office history releases are append-only';
END $$;
CREATE TRIGGER back_office_history_release_guard BEFORE INSERT OR DELETE OR UPDATE ON public.back_office_history_releases FOR EACH ROW EXECUTE FUNCTION public.back_office_history_release_guard();

CREATE FUNCTION public.back_office_erasure_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$ BEGIN
  IF TG_OP = 'INSERT' THEN
    IF current_setting('app.back_office_org',true) IS DISTINCT FROM NEW.org_id
      OR nullif(current_setting('app.back_office_actor',true),'') IS NULL THEN
      RAISE EXCEPTION 'Back Office changes require an audited transaction';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'DELETE' AND (NOT EXISTS (SELECT 1 FROM public.data_dir_firms WHERE org_id = OLD.org_id) OR public.firm_data_erasable(OLD.org_id)) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'Back Office erasures are append-only';
END $$;
CREATE TRIGGER back_office_erasure_guard BEFORE INSERT OR DELETE OR UPDATE ON public.back_office_erasures FOR EACH ROW EXECUTE FUNCTION public.back_office_erasure_guard();

-- An erased record stays as erased: a write to it changes nothing (the routes refuse it before,
-- with "This item was erased."). Only an archived row is looked up: every tombstone is archived.
CREATE FUNCTION public.back_office_erased_record_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$ BEGIN
  IF EXISTS (SELECT 1 FROM public.back_office_erasures WHERE org_id = OLD.org_id AND record_id = OLD.id) THEN RETURN NULL; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER back_office_erased_record_guard BEFORE UPDATE ON public.back_office_records FOR EACH ROW
  WHEN (OLD.data->>'archivedAt' IS NOT NULL) EXECUTE FUNCTION public.back_office_erased_record_guard();

REVOKE ALL ON FUNCTION public.back_office_history_mode(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.back_office_history_mode(text, text) TO legalwork_tenant;
GRANT EXECUTE ON FUNCTION public.back_office_history_mode(text, text) TO legalwork_service;
REVOKE ALL ON FUNCTION public.back_office_history_capture() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.back_office_history_capture() TO legalwork_tenant;
GRANT EXECUTE ON FUNCTION public.back_office_history_capture() TO legalwork_service;
REVOKE ALL ON FUNCTION public.back_office_erasure_guard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.back_office_erasure_guard() TO legalwork_tenant;
GRANT EXECUTE ON FUNCTION public.back_office_erasure_guard() TO legalwork_service;
REVOKE ALL ON FUNCTION public.back_office_erased_record_guard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.back_office_erased_record_guard() TO legalwork_tenant;
GRANT EXECUTE ON FUNCTION public.back_office_erased_record_guard() TO legalwork_service;
REVOKE ALL ON FUNCTION public.back_office_history_release_guard() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.back_office_history_release_guard() TO legalwork_tenant;
GRANT EXECUTE ON FUNCTION public.back_office_history_release_guard() TO legalwork_service;

-- --- Row security and grants, as for every firm-data table ---

ALTER TABLE public.back_office_history_releases ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY public.back_office_history_releases FORCE ROW LEVEL SECURITY;
CREATE POLICY service_access ON public.back_office_history_releases TO legalwork_service USING (true) WITH CHECK (true);
CREATE POLICY tenant_isolation ON public.back_office_history_releases TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));
GRANT SELECT,INSERT,DELETE ON TABLE public.back_office_history_releases TO legalwork_tenant;
GRANT SELECT,INSERT,DELETE ON TABLE public.back_office_history_releases TO legalwork_service;

ALTER TABLE public.back_office_record_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY public.back_office_record_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY service_access ON public.back_office_record_versions TO legalwork_service USING (true) WITH CHECK (true);
CREATE POLICY tenant_isolation ON public.back_office_record_versions TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));
GRANT SELECT,INSERT,DELETE ON TABLE public.back_office_record_versions TO legalwork_tenant;
GRANT SELECT,INSERT,DELETE ON TABLE public.back_office_record_versions TO legalwork_service;

ALTER TABLE public.back_office_erasures ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY public.back_office_erasures FORCE ROW LEVEL SECURITY;
CREATE POLICY service_access ON public.back_office_erasures TO legalwork_service USING (true) WITH CHECK (true);
CREATE POLICY tenant_isolation ON public.back_office_erasures TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));
GRANT SELECT,INSERT,DELETE ON TABLE public.back_office_erasures TO legalwork_tenant;
GRANT SELECT,INSERT,DELETE ON TABLE public.back_office_erasures TO legalwork_service;
