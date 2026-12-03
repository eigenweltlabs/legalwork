-- Legal storage, the firm's document management system (dms/), and what a
-- project keeps at the firm besides its files: its folder connections and
-- its notes and Tabular Reviews (docs/projects-and-legal-storage.md).

-- Projects are records again, shared project by project (with roles, as
-- 0001 added); folders are Legal storage's own. 0001's folder rows were
-- development data.
UPDATE public.intake_tasks SET project_id = NULL WHERE project_id IN (SELECT id FROM public.projects WHERE kind = 'folder');
DELETE FROM public.projects WHERE kind = 'folder';
ALTER TABLE public.projects DROP COLUMN parent_id;
ALTER TABLE public.projects DROP CONSTRAINT projects_kind_check;
ALTER TABLE public.projects ADD CONSTRAINT projects_kind_check CHECK ((kind = ANY (ARRAY['project'::text, 'wiki'::text])));
-- The project's note and review changes, counted (project_items.seq).
ALTER TABLE public.projects ADD COLUMN item_seq bigint DEFAULT 0 NOT NULL;

-- --- Legal storage ---

-- A folder: at the top (its owner's) or in a folder. Whoever may open a
-- folder may open what is in it. Deleted folders keep their place in trash.
CREATE TABLE public.dms_folders (
    id uuid PRIMARY KEY,
    org_id text NOT NULL REFERENCES public.data_dir_firms(org_id) ON DELETE CASCADE,
    parent_id uuid REFERENCES public.dms_folders(id) ON DELETE CASCADE,
    name text NOT NULL,
    owner_user_id text NOT NULL,
    access text DEFAULT 'members'::text NOT NULL,
    org_role text DEFAULT 'editor'::text NOT NULL,
    record_kind text,
    record_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    deleted_by text,
    deletion_id uuid,
    CONSTRAINT dms_folders_access_check CHECK ((access = ANY (ARRAY['org'::text, 'members'::text]))),
    CONSTRAINT dms_folders_org_role_check CHECK ((org_role = ANY (ARRAY['viewer'::text, 'editor'::text, 'manager'::text]))),
    CONSTRAINT dms_folders_record_check CHECK ((record_kind IS NULL AND record_id IS NULL) OR (record_kind = ANY (ARRAY['client'::text, 'matter'::text]) AND record_id IS NOT NULL))
);
CREATE INDEX dms_folders_parent ON public.dms_folders USING btree (parent_id);
CREATE INDEX dms_folders_org_owner ON public.dms_folders USING btree (org_id, owner_user_id);
-- One live name per folder (files share it: dms/ checks both under the folder's lock);
-- at the top, per owner only.
CREATE UNIQUE INDEX dms_folders_live_name ON public.dms_folders USING btree (parent_id, lower(name)) WHERE ((deleted_at IS NULL) AND (parent_id IS NOT NULL));
CREATE UNIQUE INDEX dms_folders_live_top_name ON public.dms_folders USING btree (org_id, owner_user_id, lower(name)) WHERE ((deleted_at IS NULL) AND (parent_id IS NULL));

CREATE TABLE public.dms_folder_members (
    folder_id uuid NOT NULL REFERENCES public.dms_folders(id) ON DELETE CASCADE,
    org_id text NOT NULL,
    user_id text NOT NULL,
    role text NOT NULL,
    added_at timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY (folder_id, user_id),
    CONSTRAINT dms_folder_members_role_check CHECK ((role = ANY (ARRAY['viewer'::text, 'editor'::text, 'manager'::text])))
);
CREATE INDEX dms_folder_members_user ON public.dms_folder_members USING btree (org_id, user_id);

CREATE TABLE public.dms_files (
    id uuid PRIMARY KEY,
    org_id text NOT NULL,
    folder_id uuid NOT NULL REFERENCES public.dms_folders(id) ON DELETE CASCADE,
    name text NOT NULL,
    current_revision integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    deleted_by text,
    deletion_id uuid
);
CREATE INDEX dms_files_folder ON public.dms_files USING btree (folder_id);
CREATE UNIQUE INDEX dms_files_live_name ON public.dms_files USING btree (folder_id, lower(name)) WHERE (deleted_at IS NULL);

-- Every version a file ever had. Append only.
CREATE TABLE public.dms_revisions (
    org_id text NOT NULL,
    file_id uuid NOT NULL REFERENCES public.dms_files(id) ON DELETE CASCADE,
    number integer NOT NULL,
    sha256 text NOT NULL,
    size bigint NOT NULL,
    content_type text NOT NULL,
    created_by text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    restored_from integer,
    PRIMARY KEY (file_id, number)
);
CREATE INDEX dms_revisions_sha ON public.dms_revisions USING btree (org_id, sha256);

-- File contents, content addressed per firm, one object per 8 MiB chunk.
-- `uploaded_by`: who uploaded these very bytes (dms/storage.ts).
CREATE TABLE public.dms_chunks (
    org_id text NOT NULL REFERENCES public.data_dir_firms(org_id) ON DELETE CASCADE,
    sha256 text NOT NULL,
    chunk_index integer NOT NULL,
    object_key text NOT NULL,
    size integer NOT NULL,
    uploaded_by text[] NOT NULL,
    uploaded_at timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY (org_id, sha256, chunk_index)
);

-- A content the firm hashed itself: the chunks of `sha256` are that content.
CREATE TABLE public.dms_blobs (
    org_id text NOT NULL REFERENCES public.data_dir_firms(org_id) ON DELETE CASCADE,
    sha256 text NOT NULL,
    size bigint NOT NULL,
    verified_at timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY (org_id, sha256)
);

-- Who did what in Legal storage. Append only, and no foreign keys: it outlives what it names.
CREATE TABLE public.dms_audit (
    id bigserial PRIMARY KEY,
    org_id text NOT NULL,
    at timestamp with time zone DEFAULT now() NOT NULL,
    user_id text NOT NULL,
    action text NOT NULL,
    folder_id uuid,
    file_id uuid,
    revision integer,
    details jsonb DEFAULT '{}'::jsonb NOT NULL
);
CREATE INDEX dms_audit_folder ON public.dms_audit USING btree (org_id, folder_id, id);
CREATE INDEX dms_audit_file ON public.dms_audit USING btree (org_id, file_id, id);

-- As back_office_revision_immutable: only a firm's erasure removes history.
CREATE FUNCTION public.dms_history_immutable() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$ BEGIN
  IF TG_OP='DELETE' AND (NOT EXISTS(SELECT 1 FROM public.data_dir_firms WHERE org_id =OLD.org_id) OR public.firm_data_erasable(OLD.org_id)) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'Legal storage history is append-only';
END $$;
CREATE TRIGGER dms_history_immutable BEFORE DELETE OR UPDATE ON public.dms_revisions FOR EACH ROW EXECUTE FUNCTION public.dms_history_immutable();
CREATE TRIGGER dms_history_immutable BEFORE DELETE OR UPDATE ON public.dms_audit FOR EACH ROW EXECUTE FUNCTION public.dms_history_immutable();
CREATE TRIGGER capture_object_deletion AFTER DELETE OR UPDATE OF object_key ON public.dms_chunks FOR EACH ROW EXECUTE FUNCTION public.capture_object_deletion();

-- --- Projects at the firm ---

-- The folders a project's owner shares with it: references only.
CREATE TABLE public.project_folders (
    project_id uuid NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
    id uuid NOT NULL,
    org_id text NOT NULL,
    "position" integer NOT NULL,
    kind text NOT NULL,
    name text NOT NULL,
    folder_id uuid,
    remote jsonb,
    added_by text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    PRIMARY KEY (project_id, id),
    CONSTRAINT project_folders_kind_check CHECK ((kind = ANY (ARRAY['legal-storage'::text, 'cloud'::text])))
);

-- A project's notes and Tabular Reviews, each at the change (projects.item_seq) that wrote it.
CREATE TABLE public.project_items (
    project_id uuid NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
    org_id text NOT NULL,
    kind text NOT NULL,
    key text NOT NULL,
    body text,
    sha256 text,
    seq bigint NOT NULL,
    updated_by text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    deleted_at timestamp with time zone,
    PRIMARY KEY (project_id, kind, key),
    CONSTRAINT project_items_kind_check CHECK ((kind = ANY (ARRAY['note'::text, 'review'::text])))
);
CREATE INDEX project_items_seq ON public.project_items USING btree (project_id, seq);

-- --- Row security and grants, as for every firm-data table ---

ALTER TABLE public.dms_folders ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY public.dms_folders FORCE ROW LEVEL SECURITY;
ALTER TABLE public.dms_folder_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY public.dms_folder_members FORCE ROW LEVEL SECURITY;
ALTER TABLE public.dms_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY public.dms_files FORCE ROW LEVEL SECURITY;
ALTER TABLE public.dms_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY public.dms_revisions FORCE ROW LEVEL SECURITY;
ALTER TABLE public.dms_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY public.dms_chunks FORCE ROW LEVEL SECURITY;
ALTER TABLE public.dms_blobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY public.dms_blobs FORCE ROW LEVEL SECURITY;
ALTER TABLE public.dms_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY public.dms_audit FORCE ROW LEVEL SECURITY;
ALTER TABLE public.project_folders ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY public.project_folders FORCE ROW LEVEL SECURITY;
ALTER TABLE public.project_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY public.project_items FORCE ROW LEVEL SECURITY;

CREATE POLICY service_access ON public.dms_folders TO legalwork_service USING (true) WITH CHECK (true);
CREATE POLICY service_access ON public.dms_folder_members TO legalwork_service USING (true) WITH CHECK (true);
CREATE POLICY service_access ON public.dms_files TO legalwork_service USING (true) WITH CHECK (true);
CREATE POLICY service_access ON public.dms_revisions TO legalwork_service USING (true) WITH CHECK (true);
CREATE POLICY service_access ON public.dms_chunks TO legalwork_service USING (true) WITH CHECK (true);
CREATE POLICY service_access ON public.dms_blobs TO legalwork_service USING (true) WITH CHECK (true);
CREATE POLICY service_access ON public.dms_audit TO legalwork_service USING (true) WITH CHECK (true);
CREATE POLICY service_access ON public.project_folders TO legalwork_service USING (true) WITH CHECK (true);
CREATE POLICY service_access ON public.project_items TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY tenant_isolation ON public.dms_folders TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));
CREATE POLICY tenant_isolation ON public.dms_folder_members TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));
CREATE POLICY tenant_isolation ON public.dms_files TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));
CREATE POLICY tenant_isolation ON public.dms_revisions TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));
CREATE POLICY tenant_isolation ON public.dms_chunks TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));
CREATE POLICY tenant_isolation ON public.dms_blobs TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));
CREATE POLICY tenant_isolation ON public.dms_audit TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));
CREATE POLICY tenant_isolation ON public.project_folders TO legalwork_tenant USING (((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)) AND (EXISTS ( SELECT 1
   FROM public.projects parent
  WHERE ((parent.id = project_folders.project_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))))))) WITH CHECK (((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)) AND (EXISTS ( SELECT 1
   FROM public.projects parent
  WHERE ((parent.id = project_folders.project_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)))))));
CREATE POLICY tenant_isolation ON public.project_items TO legalwork_tenant USING (((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)) AND (EXISTS ( SELECT 1
   FROM public.projects parent
  WHERE ((parent.id = project_items.project_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))))))) WITH CHECK (((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)) AND (EXISTS ( SELECT 1
   FROM public.projects parent
  WHERE ((parent.id = project_items.project_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)))))));

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.dms_folders TO legalwork_tenant;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.dms_folders TO legalwork_service;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.dms_folder_members TO legalwork_tenant;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.dms_folder_members TO legalwork_service;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.dms_files TO legalwork_tenant;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.dms_files TO legalwork_service;
GRANT SELECT,INSERT ON TABLE public.dms_revisions TO legalwork_tenant;
GRANT SELECT,INSERT ON TABLE public.dms_revisions TO legalwork_service;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.dms_chunks TO legalwork_tenant;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.dms_chunks TO legalwork_service;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.dms_blobs TO legalwork_tenant;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.dms_blobs TO legalwork_service;
GRANT SELECT,INSERT ON TABLE public.dms_audit TO legalwork_tenant;
GRANT SELECT,INSERT ON TABLE public.dms_audit TO legalwork_service;
GRANT SELECT,USAGE ON SEQUENCE public.dms_audit_id_seq TO legalwork_tenant;
GRANT SELECT,USAGE ON SEQUENCE public.dms_audit_id_seq TO legalwork_service;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.project_folders TO legalwork_tenant;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.project_folders TO legalwork_service;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.project_items TO legalwork_tenant;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.project_items TO legalwork_service;
