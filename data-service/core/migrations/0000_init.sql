-- The schema of a firm's own data service (docs/data-service.md).
--
-- The firm-data tables are exactly the platform's (generated below from its
-- migrations). Where the platform has its own records (firms, people,
-- memberships, intake addresses and their settings, submissions), this
-- database has the directory tables Eigenwelt keeps current for the firm.

-- Tenant queries always SET LOCAL ROLE legalwork_tenant; service work uses
-- legalwork_service. Neither is a login, superuser or BYPASSRLS role.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'legalwork_tenant') THEN
    CREATE ROLE legalwork_tenant NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'legalwork_service') THEN
    CREATE ROLE legalwork_service NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname IN ('legalwork_tenant', 'legalwork_service')
    AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolcanlogin)) THEN
    RAISE EXCEPTION 'Data service roles have unsafe attributes';
  END IF;
  IF pg_has_role('legalwork_tenant', 'legalwork_service', 'MEMBER') THEN
    RAISE EXCEPTION 'Tenant role must not be a member of the service role';
  END IF;
END $$;
GRANT legalwork_tenant, legalwork_service TO CURRENT_USER;
GRANT USAGE ON SCHEMA public TO legalwork_tenant, legalwork_service;

-- --- The firm-data tables, as the platform's migrations leave them. The
-- service role has no TRUNCATE, REFERENCES or TRIGGER: it works through row
-- security and the tables' triggers like every other query. ---

SET check_function_bodies = false;

CREATE SCHEMA back_office_private;

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;

CREATE TYPE public.hub_item_installation AS ENUM (
    'automatic',
    'optional'
);

CREATE TYPE public.hub_item_kind AS ENUM (
    'workflow',
    'integration',
    'preset',
    'skill',
    'mcp',
    'plugin',
    'review_set'
);

CREATE TYPE public.intake_channel AS ENUM (
    'email',
    'api'
);

CREATE TYPE public.intake_note_source AS ENUM (
    'member',
    'agent'
);

CREATE TYPE public.intake_permission_decision AS ENUM (
    'allowed',
    'rejected'
);

CREATE TYPE public.intake_task_origin AS ENUM (
    'intake',
    'desktop'
);

CREATE TYPE public.intake_task_status AS ENUM (
    'open',
    'in_progress',
    'done',
    'cancelled'
);

CREATE TYPE public.intake_visibility AS ENUM (
    'everyone',
    'assignee_and_admins'
);

CREATE TYPE public.project_access AS ENUM (
    'org',
    'members'
);

-- --- The directory: Eigenwelt's records the firm-data code reads -------------
-- Same names and columns as the platform's directory views.
-- The data service keeps them current from its poll; it never edits them otherwise.
CREATE TABLE public.data_dir_firms (
  org_id text PRIMARY KEY,
  name text NOT NULL
);
CREATE TABLE public.data_dir_users (
  user_id text PRIMARY KEY,
  name text,
  email text
);
CREATE TABLE public.data_dir_members (
  org_id text NOT NULL REFERENCES public.data_dir_firms(org_id) ON DELETE CASCADE,
  user_id text NOT NULL,
  role text NOT NULL,
  PRIMARY KEY (org_id, user_id)
);
CREATE TABLE public.data_dir_task_sources (
  endpoint_id uuid PRIMARY KEY,
  org_id text NOT NULL REFERENCES public.data_dir_firms(org_id) ON DELETE CASCADE,
  name text NOT NULL,
  visibility public.intake_visibility NOT NULL,
  initial_status public.intake_task_status NOT NULL,
  max_attachment_bytes bigint NOT NULL,
  max_submission_bytes bigint NOT NULL
);
CREATE TABLE public.data_dir_task_settings (
  org_id text PRIMARY KEY REFERENCES public.data_dir_firms(org_id) ON DELETE CASCADE,
  desktop_visibility public.intake_visibility NOT NULL
);
-- What arrived at an intake address; it came with its task and stays here.
CREATE TABLE public.data_dir_submissions (
  id uuid PRIMARY KEY,
  org_id text NOT NULL REFERENCES public.data_dir_firms(org_id) ON DELETE CASCADE,
  channel public.intake_channel NOT NULL,
  sender_email text,
  auth_results jsonb,
  raw_payload jsonb NOT NULL,
  permission_decision public.intake_permission_decision NOT NULL,
  permission_reason text NOT NULL,
  received_at timestamp without time zone NOT NULL
);

CREATE FUNCTION public.back_office_poke() RETURNS trigger
    LANGUAGE plpgsql
    AS $$ BEGIN
  PERFORM pg_notify('eigenwelt_sync', json_build_object('org',NEW.org_id,'kind','backOffice')::text);
  RETURN NEW;
END $$;

CREATE FUNCTION public.back_office_revision_append_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE stream public.back_office_revision_streams; previous public.back_office_revision_entries; authority_key bytea;
BEGIN
  SELECT key INTO STRICT authority_key FROM back_office_private.revision_authority WHERE id=1;
  IF NEW.authorization_body::jsonb IS DISTINCT FROM jsonb_build_object('orgId',NEW.org_id,'sequence',NEW.sequence,'eventId',NEW.event_id,'pendingId',NEW.pending_id,'proof',NEW.proof,'sealed',NEW.sealed,'stateNonce',NEW.authorization_body::jsonb->'stateNonce')
    OR NEW.authorization_tag IS DISTINCT FROM encode(public.hmac(convert_to(NEW.authorization_body,'UTF8'),authority_key,'sha256'),'hex') THEN
    RAISE EXCEPTION 'Back Office revision requires server signing authority';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('LegalWork.BackOffice.Revision.v1:'||NEW.org_id,0));
  SELECT * INTO STRICT stream FROM public.back_office_revision_streams WHERE org_id=NEW.org_id;
  SELECT * INTO previous FROM public.back_office_revision_entries WHERE org_id=NEW.org_id ORDER BY sequence DESC LIMIT 1;
  IF current_setting('app.back_office_org',true) IS DISTINCT FROM NEW.org_id
    OR current_setting('app.back_office_finalize',true) IS DISTINCT FROM '1'
    OR NEW.sequence <> COALESCE(previous.sequence,0)+1
    OR (NEW.proof->>'version') IS DISTINCT FROM '2'
    OR (NEW.proof->>'sequence')::bigint <> NEW.sequence
    OR NEW.proof->>'streamId' IS DISTINCT FROM stream.stream_id::text
    OR NEW.proof->>'publicKey' IS DISTINCT FROM stream.public_key
    OR NEW.proof->>'previousHash' IS DISTINCT FROM COALESCE(previous.proof->>'hash',repeat('0',64))
    OR (NEW.pending_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.back_office_revision_pending WHERE id=NEW.pending_id AND org_id=NEW.org_id AND transaction_id=txid_current())) THEN
    RAISE EXCEPTION 'Back Office revision must extend its pinned stream in the audited transaction';
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION public.back_office_revision_capture() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE previous_row jsonb; next_row jsonb; firm text; target text; kind text; actor_value jsonb;
BEGIN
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
  INSERT INTO public.back_office_revision_pending(org_id,transaction_id,entity_type,entity_id,previous_data,next_data,actor,action,model_revision)
    VALUES(firm,txid_current(),kind,target,previous_row-'org_id',next_row-'org_id',actor_value,
      COALESCE(nullif(current_setting('app.back_office_action',true),''),kind||'.'||lower(TG_OP)),
      COALESCE((next_row->'data'->>'schemaRevision')::integer,(SELECT revision FROM public.back_office_models WHERE org_id=firm),0));
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION public.back_office_revision_commit_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE firm text;
BEGIN
  firm := COALESCE(to_jsonb(NEW)->>'org_id',to_jsonb(OLD)->>'org_id');
  IF EXISTS(SELECT 1 FROM public.back_office_revision_pending WHERE org_id=firm AND transaction_id=txid_current()) THEN
    RAISE EXCEPTION 'Back Office changes cannot commit without signed revision history';
  END IF;
  RETURN NULL;
END $$;

CREATE FUNCTION public.back_office_revision_immutable() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$ BEGIN
  IF TG_TABLE_NAME='back_office_audit' AND TG_OP='DELETE' AND (NOT EXISTS(SELECT 1 FROM public.data_dir_firms WHERE org_id =OLD.org_id) OR public.firm_data_erasable(OLD.org_id)) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'Back Office revision history is append-only';
END $$;

CREATE FUNCTION public.back_office_revision_key_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.data_dir_firms WHERE org_id = OLD.org_id) OR public.firm_data_erasable(OLD.org_id) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'Back Office content keys are erased only with their firm';
END $$;

CREATE FUNCTION public.back_office_revision_nonce_cache() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE nonce jsonb;
BEGIN
  IF NEW.proof->>'entityType'='directory' THEN RETURN NEW; END IF;
  nonce := NEW.authorization_body::jsonb->'stateNonce';
  IF NEW.proof->>'afterHash'='74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b' THEN
    IF nonce IS DISTINCT FROM 'null'::jsonb THEN RAISE EXCEPTION 'Deleted audit state must have no nonce'; END IF;
    DELETE FROM public.back_office_revision_state_nonces WHERE org_id=NEW.org_id AND entity_key=NEW.proof->>'entityKey';
  ELSE
    IF jsonb_typeof(nonce) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'Nonempty audit state requires its encrypted nonce'; END IF;
    INSERT INTO public.back_office_revision_state_nonces(org_id,entity_key,sequence,sealed_nonce)
      VALUES(NEW.org_id,NEW.proof->>'entityKey',NEW.sequence,nonce)
      ON CONFLICT(org_id,entity_key) DO UPDATE SET sequence=EXCLUDED.sequence,sealed_nonce=EXCLUDED.sealed_nonce;
  END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION public.back_office_revision_pending_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$ BEGIN
  IF OLD.transaction_id <> txid_current()
    OR current_setting('app.back_office_finalize',true) IS DISTINCT FROM '1'
    OR NOT EXISTS(SELECT 1 FROM public.back_office_revision_entries WHERE org_id=OLD.org_id AND pending_id=OLD.id) THEN
    RAISE EXCEPTION 'Back Office pending evidence requires its signed revision';
  END IF;
  RETURN OLD;
END $$;

CREATE FUNCTION public.back_office_revision_policy_capture() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE previous_entries jsonb := '{}'::jsonb; next_entries jsonb := '{}'::jsonb; firm text; actor_value jsonb;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    firm := OLD.org_id;
    SELECT COALESCE(jsonb_object_agg(key,value),'{}'::jsonb) INTO previous_entries FROM jsonb_each(OLD.entries) WHERE key LIKE 'backOffice.%';
  END IF;
  IF TG_OP <> 'DELETE' THEN
    firm := NEW.org_id;
    SELECT COALESCE(jsonb_object_agg(key,value),'{}'::jsonb) INTO next_entries FROM jsonb_each(NEW.entries) WHERE key LIKE 'backOffice.%';
  END IF;
  IF TG_OP='UPDATE' AND OLD.org_id IS DISTINCT FROM NEW.org_id THEN
    RAISE EXCEPTION 'Firm policies cannot move between organizations';
  END IF;
  IF previous_entries IS NOT DISTINCT FROM next_entries OR NOT EXISTS(SELECT 1 FROM public.data_dir_firms WHERE org_id =firm) OR (TG_OP='DELETE' AND public.firm_data_erasable(firm)) THEN
    IF TG_OP='DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('LegalWork.BackOffice.Revision.v1:'||firm,0));
  IF NOT EXISTS(SELECT 1 FROM public.back_office_revision_streams WHERE org_id=firm) THEN
    IF TG_OP='DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF current_setting('app.back_office_org',true) IS DISTINCT FROM firm OR nullif(current_setting('app.back_office_actor',true),'') IS NULL THEN
    RAISE EXCEPTION 'Back Office permission changes require an audited transaction';
  END IF;
  actor_value := current_setting('app.back_office_actor',true)::jsonb;
  IF nullif(current_setting('app.user_id',true),'') IS NOT NULL AND actor_value->>'id' IS DISTINCT FROM current_setting('app.user_id',true) THEN
    RAISE EXCEPTION 'Back Office policy actor differs from the authenticated caller';
  END IF;
  INSERT INTO public.back_office_revision_pending(org_id,transaction_id,entity_type,entity_id,previous_data,next_data,actor,action,model_revision)
    VALUES(firm,txid_current(),'policy','permissions',previous_entries,next_entries,actor_value,
      COALESCE(nullif(current_setting('app.back_office_action',true),''),'policy.permissions'),
      COALESCE((SELECT revision FROM public.back_office_models WHERE org_id=firm),0));
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;

CREATE FUNCTION public.capture_object_deletion() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
BEGIN
  IF OLD.object_key IS NOT NULL THEN
    IF TG_OP = 'DELETE' THEN
      INSERT INTO public.object_deletions (object_key) VALUES (OLD.object_key) ON CONFLICT DO NOTHING;
    ELSIF OLD.object_key IS DISTINCT FROM NEW.object_key THEN
      INSERT INTO public.object_deletions (object_key) VALUES (OLD.object_key) ON CONFLICT DO NOTHING;
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

CREATE FUNCTION public.eigenwelt_resource_sync_poke() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  PERFORM pg_notify('eigenwelt_sync', json_build_object(
    'org', NEW.org_id,
    'kind', CASE WHEN NEW.kind = 'wiki' THEN 'wikis' ELSE 'projects' END
  )::text);
  RETURN NULL;
END
$$;

CREATE FUNCTION public.eigenwelt_sync_poke() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  org text;
BEGIN
  IF TG_OP = 'DELETE' THEN org := OLD.org_id; ELSE org := NEW.org_id; END IF;
  PERFORM pg_notify('eigenwelt_sync', json_build_object('org', org, 'kind', TG_ARGV[0])::text);
  RETURN NULL;
END
$$;

CREATE FUNCTION public.erase_moved_firm_back_office(firm text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$ BEGIN
  IF NOT public.firm_data_erasable(firm) THEN
    RAISE EXCEPTION 'Only the copy of a firm that moved its data is erased, in a transaction that names it';
  END IF;
  DELETE FROM public.back_office_audit WHERE org_id = firm;
  DELETE FROM public.back_office_revision_keys WHERE org_id = firm;
END $$;

CREATE FUNCTION public.firm_data_erasable(firm text) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$ SELECT false $$;

CREATE TABLE back_office_private.revision_authority (
    id integer NOT NULL,
    key bytea NOT NULL,
    CONSTRAINT revision_authority_id_check CHECK ((id = 1)),
    CONSTRAINT revision_authority_key_check CHECK ((octet_length(key) = 32))
);

CREATE TABLE public.back_office_audit (
    id bigint NOT NULL,
    org_id text NOT NULL,
    user_id text NOT NULL,
    operation_id uuid NOT NULL,
    data jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.back_office_audit FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE public.back_office_audit_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.back_office_audit_id_seq OWNED BY public.back_office_audit.id;

CREATE TABLE public.back_office_files (
    org_id text NOT NULL,
    id uuid NOT NULL,
    record_id uuid NOT NULL,
    object_id text NOT NULL,
    field_id text NOT NULL,
    data jsonb NOT NULL,
    object_key text NOT NULL,
    created_by text NOT NULL,
    uploaded_at timestamp without time zone,
    created_at timestamp without time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.back_office_files FORCE ROW LEVEL SECURITY;

CREATE TABLE public.back_office_models (
    org_id text NOT NULL,
    model jsonb NOT NULL,
    views jsonb DEFAULT '[]'::jsonb NOT NULL,
    revision integer DEFAULT 1 NOT NULL,
    cursor bigint DEFAULT 0 NOT NULL
);

ALTER TABLE ONLY public.back_office_models FORCE ROW LEVEL SECURITY;

CREATE TABLE public.back_office_operations (
    org_id text NOT NULL,
    id uuid NOT NULL,
    user_id text NOT NULL,
    hash text NOT NULL,
    result jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.back_office_operations FORCE ROW LEVEL SECURITY;

CREATE TABLE public.back_office_records (
    org_id text NOT NULL,
    id uuid NOT NULL,
    object_id text NOT NULL,
    data jsonb NOT NULL,
    revision integer NOT NULL,
    seq bigint NOT NULL
);

ALTER TABLE ONLY public.back_office_records FORCE ROW LEVEL SECURITY;

CREATE TABLE public.back_office_revision_entries (
    org_id text NOT NULL,
    sequence bigint NOT NULL,
    event_id uuid NOT NULL,
    pending_id bigint,
    proof jsonb NOT NULL,
    sealed jsonb NOT NULL,
    authorization_body text NOT NULL,
    authorization_tag text NOT NULL,
    CONSTRAINT back_office_revision_sequence_positive CHECK ((sequence > 0))
);

ALTER TABLE ONLY public.back_office_revision_entries FORCE ROW LEVEL SECURITY;

CREATE TABLE public.back_office_revision_keys (
    org_id text NOT NULL,
    wrapped_key jsonb NOT NULL
);

ALTER TABLE ONLY public.back_office_revision_keys FORCE ROW LEVEL SECURITY;

CREATE TABLE public.back_office_revision_pending (
    id bigint NOT NULL,
    org_id text NOT NULL,
    transaction_id bigint NOT NULL,
    entity_type text NOT NULL,
    entity_id text NOT NULL,
    previous_data jsonb,
    next_data jsonb,
    actor jsonb NOT NULL,
    action text NOT NULL,
    model_revision integer NOT NULL,
    recorded_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);

ALTER TABLE ONLY public.back_office_revision_pending FORCE ROW LEVEL SECURITY;

CREATE SEQUENCE public.back_office_revision_pending_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

ALTER SEQUENCE public.back_office_revision_pending_id_seq OWNED BY public.back_office_revision_pending.id;

CREATE TABLE public.back_office_revision_state_nonces (
    org_id text NOT NULL,
    entity_key text NOT NULL,
    sequence bigint NOT NULL,
    sealed_nonce jsonb NOT NULL
);

ALTER TABLE ONLY public.back_office_revision_state_nonces FORCE ROW LEVEL SECURITY;

CREATE TABLE public.back_office_revision_streams (
    org_id text NOT NULL,
    stream_id uuid NOT NULL,
    public_key text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.back_office_revision_streams FORCE ROW LEVEL SECURITY;

CREATE TABLE public.calendar_feeds (
    hash text NOT NULL,
    org_id text NOT NULL,
    user_id text NOT NULL,
    project_id uuid,
    created_at timestamp without time zone DEFAULT now() NOT NULL,
    snapshot jsonb,
    updated_at timestamp without time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.calendar_feeds FORCE ROW LEVEL SECURITY;

CREATE TABLE public.calendar_reminder_deliveries (
    key text NOT NULL,
    user_id text NOT NULL,
    delivered_at timestamp without time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.calendar_reminder_deliveries FORCE ROW LEVEL SECURITY;

CREATE TABLE public.calendar_reminders (
    key text NOT NULL,
    project_id uuid NOT NULL,
    item_id uuid NOT NULL,
    assignee_user_id text,
    data jsonb NOT NULL,
    due_at timestamp without time zone NOT NULL
);

ALTER TABLE ONLY public.calendar_reminders FORCE ROW LEVEL SECURITY;

CREATE TABLE public.desktop_settings (
    org_id text NOT NULL,
    user_id text NOT NULL,
    revision integer DEFAULT 1 NOT NULL,
    sandbox jsonb NOT NULL,
    updated_at timestamp without time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.desktop_settings FORCE ROW LEVEL SECURITY;

CREATE TABLE public.hub_items (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    org_id text NOT NULL,
    kind public.hub_item_kind NOT NULL,
    name text NOT NULL,
    description text,
    created_by_user_id text NOT NULL,
    payload text NOT NULL,
    version bigint DEFAULT 1 NOT NULL,
    created_at timestamp without time zone DEFAULT now() NOT NULL,
    updated_at timestamp without time zone DEFAULT now() NOT NULL,
    pinned boolean DEFAULT false NOT NULL,
    installation public.hub_item_installation DEFAULT 'optional'::public.hub_item_installation NOT NULL
);

ALTER TABLE ONLY public.hub_items FORCE ROW LEVEL SECURITY;

CREATE TABLE public.hub_secrets (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    org_id text NOT NULL,
    hub_item_id uuid NOT NULL,
    ciphertext text NOT NULL,
    iv text NOT NULL,
    auth_tag text NOT NULL,
    key_version integer DEFAULT 1 NOT NULL,
    allow text DEFAULT '"all"'::text NOT NULL,
    created_by_user_id text NOT NULL,
    created_at timestamp without time zone DEFAULT now() NOT NULL,
    updated_at timestamp without time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.hub_secrets FORCE ROW LEVEL SECURITY;

CREATE TABLE public.intake_attachments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    task_id uuid NOT NULL,
    filename text NOT NULL,
    content_type text NOT NULL,
    size bigint NOT NULL,
    sha256 text NOT NULL,
    bytes bytea,
    object_key text
);

ALTER TABLE ONLY public.intake_attachments FORCE ROW LEVEL SECURITY;

CREATE TABLE public.intake_task_notes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    org_id text NOT NULL,
    task_id uuid NOT NULL,
    author_user_id text NOT NULL,
    source public.intake_note_source DEFAULT 'member'::public.intake_note_source NOT NULL,
    body text NOT NULL,
    created_at timestamp without time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.intake_task_notes FORCE ROW LEVEL SECURITY;

CREATE TABLE public.intake_tasks (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    org_id text NOT NULL,
    endpoint_id uuid,
    submission_id uuid,
    title text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    status public.intake_task_status DEFAULT 'open'::public.intake_task_status NOT NULL,
    priority integer DEFAULT 2 NOT NULL,
    due_date timestamp without time zone,
    assignee_user_id text,
    assignment_note text,
    workflow_hub_item_id uuid,
    workflow_version bigint,
    cloud_run_id text,
    last_local_run_at timestamp without time zone,
    last_local_run_by_user_id text,
    created_at timestamp without time zone DEFAULT now() NOT NULL,
    updated_at timestamp without time zone DEFAULT now() NOT NULL,
    origin public.intake_task_origin DEFAULT 'intake'::public.intake_task_origin NOT NULL,
    created_by_user_id text,
    deleted_at timestamp without time zone,
    field_times jsonb DEFAULT '{}'::jsonb NOT NULL,
    tags jsonb DEFAULT '[]'::jsonb NOT NULL,
    project_id uuid,
    withdrawn_at timestamp without time zone,
    due_date_day date
);

ALTER TABLE ONLY public.intake_tasks FORCE ROW LEVEL SECURITY;

CREATE TABLE public.native_link_receipts (
    org_id text NOT NULL,
    user_id text NOT NULL,
    stamp uuid NOT NULL,
    hash text NOT NULL
);

ALTER TABLE ONLY public.native_link_receipts FORCE ROW LEVEL SECURITY;

CREATE TABLE public.native_record_links (
    org_id text NOT NULL,
    kind text NOT NULL,
    source_id uuid NOT NULL,
    project_key text NOT NULL,
    record_id uuid NOT NULL,
    present boolean DEFAULT true NOT NULL,
    generation uuid
);

ALTER TABLE ONLY public.native_record_links FORCE ROW LEVEL SECURITY;

CREATE TABLE public.object_deletions (
    object_key text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    available_at timestamp with time zone DEFAULT now() NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    lease_token uuid,
    lease_until timestamp with time zone,
    last_failure_at timestamp with time zone
);

ALTER TABLE ONLY public.object_deletions FORCE ROW LEVEL SECURITY;

CREATE TABLE public.org_policies (
    org_id text NOT NULL,
    revision integer NOT NULL,
    entries jsonb DEFAULT '{}'::jsonb NOT NULL,
    updated_by_user_id text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.org_policies FORCE ROW LEVEL SECURITY;

CREATE TABLE public.org_policy_revisions (
    org_id text NOT NULL,
    revision integer NOT NULL,
    entries jsonb NOT NULL,
    actor_user_id text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.org_policy_revisions FORCE ROW LEVEL SECURITY;

CREATE TABLE public.org_policy_secrets (
    org_id text NOT NULL,
    ref text NOT NULL,
    ciphertext text NOT NULL,
    iv text NOT NULL,
    auth_tag text NOT NULL,
    key_version integer NOT NULL,
    updated_by_user_id text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.org_policy_secrets FORCE ROW LEVEL SECURITY;

CREATE TABLE public.org_storage_connections (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    org_id text NOT NULL,
    ciphertext text NOT NULL,
    iv text NOT NULL,
    auth_tag text NOT NULL,
    key_version integer NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    created_by_user_id text NOT NULL,
    updated_by_user_id text NOT NULL,
    created_at timestamp without time zone DEFAULT now() NOT NULL,
    updated_at timestamp without time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.org_storage_connections FORCE ROW LEVEL SECURITY;

CREATE TABLE public.project_blob_chunks (
    project_id uuid NOT NULL,
    sha256 text NOT NULL,
    chunk_index integer NOT NULL,
    created_at timestamp without time zone DEFAULT now() NOT NULL,
    object_key text NOT NULL,
    uploaded_at timestamp without time zone
);

ALTER TABLE ONLY public.project_blob_chunks FORCE ROW LEVEL SECURITY;

CREATE TABLE public.project_calendar_history (
    project_id uuid NOT NULL,
    id uuid NOT NULL,
    revision integer NOT NULL,
    data jsonb NOT NULL,
    created_at timestamp without time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.project_calendar_history FORCE ROW LEVEL SECURITY;

CREATE TABLE public.project_calendars (
    project_id uuid NOT NULL,
    id uuid NOT NULL,
    uid text NOT NULL,
    revision integer NOT NULL,
    operation_hash text NOT NULL,
    data jsonb NOT NULL,
    updated_at timestamp without time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.project_calendars FORCE ROW LEVEL SECURITY;

CREATE TABLE public.project_file_removals (
    project_id uuid NOT NULL,
    path_key text NOT NULL,
    path text NOT NULL,
    seq bigint NOT NULL
);

ALTER TABLE ONLY public.project_file_removals FORCE ROW LEVEL SECURITY;

CREATE TABLE public.project_files (
    project_id uuid NOT NULL,
    path_key text NOT NULL,
    path text NOT NULL,
    sha256 text NOT NULL,
    size bigint NOT NULL,
    content_type text NOT NULL,
    updated_by_user_id text NOT NULL,
    updated_at timestamp without time zone DEFAULT now() NOT NULL,
    review_sources text[],
    seq bigint DEFAULT 0 NOT NULL
);

ALTER TABLE ONLY public.project_files FORCE ROW LEVEL SECURITY;

CREATE TABLE public.project_members (
    project_id uuid NOT NULL,
    user_id text NOT NULL,
    added_at timestamp without time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.project_members FORCE ROW LEVEL SECURITY;

CREATE TABLE public.projects (
    id uuid NOT NULL,
    org_id text NOT NULL,
    owner_user_id text NOT NULL,
    name text NOT NULL,
    fields jsonb DEFAULT '[]'::jsonb NOT NULL,
    scope jsonb NOT NULL,
    access public.project_access DEFAULT 'members'::public.project_access NOT NULL,
    field_times jsonb DEFAULT '{}'::jsonb NOT NULL,
    deleted_at timestamp without time zone,
    created_at timestamp without time zone DEFAULT now() NOT NULL,
    updated_at timestamp without time zone DEFAULT now() NOT NULL,
    file_seq bigint DEFAULT 0 NOT NULL,
    listing_reset_seq bigint DEFAULT 0 NOT NULL,
    remote_config jsonb,
    personalization_prompt text,
    kind text DEFAULT 'project'::text NOT NULL,
    CONSTRAINT project_personalization_length CHECK ((char_length(personalization_prompt) <= 12000)),
    CONSTRAINT projects_kind_check CHECK ((kind = ANY (ARRAY['project'::text, 'wiki'::text])))
);

ALTER TABLE ONLY public.projects FORCE ROW LEVEL SECURITY;

ALTER TABLE ONLY public.back_office_audit ALTER COLUMN id SET DEFAULT nextval('public.back_office_audit_id_seq'::regclass);

ALTER TABLE ONLY public.back_office_revision_pending ALTER COLUMN id SET DEFAULT nextval('public.back_office_revision_pending_id_seq'::regclass);

ALTER TABLE ONLY back_office_private.revision_authority
    ADD CONSTRAINT revision_authority_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.back_office_audit
    ADD CONSTRAINT back_office_audit_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.back_office_files
    ADD CONSTRAINT back_office_files_pkey PRIMARY KEY (org_id, id);

ALTER TABLE ONLY public.back_office_models
    ADD CONSTRAINT back_office_models_pkey PRIMARY KEY (org_id);

ALTER TABLE ONLY public.back_office_operations
    ADD CONSTRAINT back_office_operations_pkey PRIMARY KEY (org_id, id);

ALTER TABLE ONLY public.back_office_records
    ADD CONSTRAINT back_office_records_pkey PRIMARY KEY (org_id, id);

ALTER TABLE ONLY public.back_office_revision_entries
    ADD CONSTRAINT back_office_revision_entries_event_id_key UNIQUE (event_id);

ALTER TABLE ONLY public.back_office_revision_entries
    ADD CONSTRAINT back_office_revision_entries_pending_id_key UNIQUE (pending_id);

ALTER TABLE ONLY public.back_office_revision_entries
    ADD CONSTRAINT back_office_revision_entries_pkey PRIMARY KEY (org_id, sequence);

ALTER TABLE ONLY public.back_office_revision_keys
    ADD CONSTRAINT back_office_revision_keys_pkey PRIMARY KEY (org_id);

ALTER TABLE ONLY public.back_office_revision_pending
    ADD CONSTRAINT back_office_revision_pending_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.back_office_revision_state_nonces
    ADD CONSTRAINT back_office_revision_state_nonces_pkey PRIMARY KEY (org_id, entity_key);

ALTER TABLE ONLY public.back_office_revision_streams
    ADD CONSTRAINT back_office_revision_streams_pkey PRIMARY KEY (org_id);

ALTER TABLE ONLY public.back_office_revision_streams
    ADD CONSTRAINT back_office_revision_streams_stream_id_key UNIQUE (stream_id);

ALTER TABLE ONLY public.calendar_feeds
    ADD CONSTRAINT calendar_feeds_pkey PRIMARY KEY (hash);

ALTER TABLE ONLY public.calendar_reminder_deliveries
    ADD CONSTRAINT calendar_reminder_deliveries_pkey PRIMARY KEY (key, user_id);

ALTER TABLE ONLY public.calendar_reminders
    ADD CONSTRAINT calendar_reminders_pkey PRIMARY KEY (key);

ALTER TABLE ONLY public.desktop_settings
    ADD CONSTRAINT desktop_settings_org_id_user_id_pk PRIMARY KEY (org_id, user_id);

ALTER TABLE ONLY public.hub_items
    ADD CONSTRAINT hub_items_id_org UNIQUE (id, org_id);

ALTER TABLE ONLY public.hub_items
    ADD CONSTRAINT hub_items_org_author_kind_name UNIQUE (org_id, created_by_user_id, kind, name);

ALTER TABLE ONLY public.hub_items
    ADD CONSTRAINT hub_items_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.hub_secrets
    ADD CONSTRAINT hub_secrets_item UNIQUE (hub_item_id);

ALTER TABLE ONLY public.hub_secrets
    ADD CONSTRAINT hub_secrets_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.intake_attachments
    ADD CONSTRAINT intake_attachments_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.intake_task_notes
    ADD CONSTRAINT intake_task_notes_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.intake_tasks
    ADD CONSTRAINT intake_tasks_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.native_link_receipts
    ADD CONSTRAINT native_link_receipts_pkey PRIMARY KEY (org_id, user_id, stamp);

ALTER TABLE ONLY public.native_record_links
    ADD CONSTRAINT native_record_links_pkey PRIMARY KEY (org_id, kind, source_id, project_key, record_id);

ALTER TABLE ONLY public.object_deletions
    ADD CONSTRAINT object_deletions_pkey PRIMARY KEY (object_key);

ALTER TABLE ONLY public.org_policies
    ADD CONSTRAINT org_policies_pkey PRIMARY KEY (org_id);

ALTER TABLE ONLY public.org_policy_revisions
    ADD CONSTRAINT org_policy_revisions_org_id_revision_pk PRIMARY KEY (org_id, revision);

ALTER TABLE ONLY public.org_policy_secrets
    ADD CONSTRAINT org_policy_secrets_org_id_ref_pk PRIMARY KEY (org_id, ref);

ALTER TABLE ONLY public.org_storage_connections
    ADD CONSTRAINT org_storage_connections_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.project_blob_chunks
    ADD CONSTRAINT project_blob_chunks_project_id_sha256_chunk_index_pk PRIMARY KEY (project_id, sha256, chunk_index);

ALTER TABLE ONLY public.project_calendar_history
    ADD CONSTRAINT project_calendar_history_pkey PRIMARY KEY (project_id, id, revision);

ALTER TABLE ONLY public.project_calendars
    ADD CONSTRAINT project_calendars_pkey PRIMARY KEY (project_id, id);

ALTER TABLE ONLY public.project_calendars
    ADD CONSTRAINT project_calendars_project_id_uid_key UNIQUE (project_id, uid);

ALTER TABLE ONLY public.project_file_removals
    ADD CONSTRAINT project_file_removals_project_id_path_key_pk PRIMARY KEY (project_id, path_key);

ALTER TABLE ONLY public.project_files
    ADD CONSTRAINT project_files_project_id_path_key_pk PRIMARY KEY (project_id, path_key);

ALTER TABLE ONLY public.project_members
    ADD CONSTRAINT project_members_project_id_user_id_pk PRIMARY KEY (project_id, user_id);

ALTER TABLE ONLY public.projects
    ADD CONSTRAINT projects_pkey PRIMARY KEY (id);

CREATE TRIGGER back_office_model_poke AFTER INSERT OR UPDATE ON public.back_office_models FOR EACH ROW EXECUTE FUNCTION public.back_office_poke();

CREATE TRIGGER back_office_revision_append_guard BEFORE INSERT ON public.back_office_revision_entries FOR EACH ROW EXECUTE FUNCTION public.back_office_revision_append_guard();

CREATE TRIGGER back_office_revision_capture AFTER INSERT OR DELETE OR UPDATE ON public.back_office_files FOR EACH ROW EXECUTE FUNCTION public.back_office_revision_capture();

CREATE TRIGGER back_office_revision_capture AFTER INSERT OR DELETE OR UPDATE ON public.back_office_models FOR EACH ROW EXECUTE FUNCTION public.back_office_revision_capture();

CREATE TRIGGER back_office_revision_capture AFTER INSERT OR DELETE OR UPDATE ON public.back_office_operations FOR EACH ROW EXECUTE FUNCTION public.back_office_revision_capture();

CREATE TRIGGER back_office_revision_capture AFTER INSERT OR DELETE OR UPDATE ON public.back_office_records FOR EACH ROW EXECUTE FUNCTION public.back_office_revision_capture();

CREATE CONSTRAINT TRIGGER back_office_revision_commit_guard AFTER INSERT OR DELETE OR UPDATE ON public.back_office_files DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.back_office_revision_commit_guard();

CREATE CONSTRAINT TRIGGER back_office_revision_commit_guard AFTER INSERT OR DELETE OR UPDATE ON public.back_office_models DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.back_office_revision_commit_guard();

CREATE CONSTRAINT TRIGGER back_office_revision_commit_guard AFTER INSERT OR DELETE OR UPDATE ON public.back_office_operations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.back_office_revision_commit_guard();

CREATE CONSTRAINT TRIGGER back_office_revision_commit_guard AFTER INSERT OR DELETE OR UPDATE ON public.back_office_records DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.back_office_revision_commit_guard();

CREATE CONSTRAINT TRIGGER back_office_revision_commit_guard AFTER INSERT OR DELETE OR UPDATE ON public.org_policies DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.back_office_revision_commit_guard();

CREATE TRIGGER back_office_revision_immutable BEFORE DELETE OR UPDATE ON public.back_office_audit FOR EACH ROW EXECUTE FUNCTION public.back_office_revision_immutable();

CREATE TRIGGER back_office_revision_immutable BEFORE DELETE OR UPDATE ON public.back_office_revision_entries FOR EACH ROW EXECUTE FUNCTION public.back_office_revision_immutable();

CREATE TRIGGER back_office_revision_immutable BEFORE DELETE OR UPDATE ON public.back_office_revision_streams FOR EACH ROW EXECUTE FUNCTION public.back_office_revision_immutable();

CREATE TRIGGER back_office_revision_key_guard BEFORE DELETE ON public.back_office_revision_keys FOR EACH ROW EXECUTE FUNCTION public.back_office_revision_key_guard();

CREATE TRIGGER back_office_revision_nonce_cache AFTER INSERT ON public.back_office_revision_entries FOR EACH ROW EXECUTE FUNCTION public.back_office_revision_nonce_cache();

CREATE TRIGGER back_office_revision_pending_guard BEFORE DELETE ON public.back_office_revision_pending FOR EACH ROW EXECUTE FUNCTION public.back_office_revision_pending_guard();

CREATE TRIGGER back_office_revision_pending_no_update BEFORE UPDATE ON public.back_office_revision_pending FOR EACH ROW EXECUTE FUNCTION public.back_office_revision_immutable();

CREATE TRIGGER back_office_revision_policy_capture AFTER INSERT OR DELETE OR UPDATE ON public.org_policies FOR EACH ROW EXECUTE FUNCTION public.back_office_revision_policy_capture();

CREATE TRIGGER capture_object_deletion AFTER DELETE OR UPDATE OF object_key ON public.back_office_files FOR EACH ROW EXECUTE FUNCTION public.capture_object_deletion();

CREATE TRIGGER capture_object_deletion AFTER DELETE OR UPDATE OF object_key ON public.intake_attachments FOR EACH ROW EXECUTE FUNCTION public.capture_object_deletion();

CREATE TRIGGER capture_object_deletion AFTER DELETE OR UPDATE OF object_key ON public.project_blob_chunks FOR EACH ROW EXECUTE FUNCTION public.capture_object_deletion();

CREATE TRIGGER hub_items_sync_poke AFTER INSERT OR DELETE OR UPDATE ON public.hub_items FOR EACH ROW EXECUTE FUNCTION public.eigenwelt_sync_poke('hub');

CREATE TRIGGER hub_secrets_sync_poke AFTER INSERT OR DELETE OR UPDATE ON public.hub_secrets FOR EACH ROW EXECUTE FUNCTION public.eigenwelt_sync_poke('hub');

CREATE TRIGGER intake_tasks_sync_poke AFTER INSERT OR DELETE OR UPDATE ON public.intake_tasks FOR EACH ROW EXECUTE FUNCTION public.eigenwelt_sync_poke('tasks');

CREATE TRIGGER org_policies_sync_poke AFTER INSERT OR UPDATE ON public.org_policies FOR EACH ROW EXECUTE FUNCTION public.eigenwelt_sync_poke('policy');

CREATE TRIGGER projects_sync_poke AFTER INSERT OR UPDATE ON public.projects FOR EACH ROW EXECUTE FUNCTION public.eigenwelt_resource_sync_poke();

ALTER TABLE ONLY public.back_office_audit
    ADD CONSTRAINT back_office_audit_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.data_dir_firms(org_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.back_office_files
    ADD CONSTRAINT back_office_files_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.data_dir_firms(org_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.back_office_models
    ADD CONSTRAINT back_office_models_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.data_dir_firms(org_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.back_office_operations
    ADD CONSTRAINT back_office_operations_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.data_dir_firms(org_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.back_office_records
    ADD CONSTRAINT back_office_records_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.data_dir_firms(org_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.back_office_revision_entries
    ADD CONSTRAINT back_office_revision_entries_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.back_office_revision_streams(org_id);

ALTER TABLE ONLY public.back_office_revision_keys
    ADD CONSTRAINT back_office_revision_keys_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.data_dir_firms(org_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.back_office_revision_state_nonces
    ADD CONSTRAINT back_office_revision_state_nonces_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.data_dir_firms(org_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.calendar_feeds
    ADD CONSTRAINT calendar_feeds_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.data_dir_firms(org_id);

ALTER TABLE ONLY public.calendar_feeds
    ADD CONSTRAINT calendar_feeds_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.calendar_reminder_deliveries
    ADD CONSTRAINT calendar_reminder_deliveries_key_fkey FOREIGN KEY (key) REFERENCES public.calendar_reminders(key) ON DELETE CASCADE;

ALTER TABLE ONLY public.calendar_reminders
    ADD CONSTRAINT calendar_reminders_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.desktop_settings
    ADD CONSTRAINT desktop_settings_org_id_orgs_clerk_org_id_fk FOREIGN KEY (org_id) REFERENCES public.data_dir_firms(org_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.hub_items
    ADD CONSTRAINT hub_items_org_id_orgs_clerk_org_id_fk FOREIGN KEY (org_id) REFERENCES public.data_dir_firms(org_id);

ALTER TABLE ONLY public.hub_secrets
    ADD CONSTRAINT hub_secrets_item_org_fk FOREIGN KEY (hub_item_id, org_id) REFERENCES public.hub_items(id, org_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.hub_secrets
    ADD CONSTRAINT hub_secrets_org_id_orgs_clerk_org_id_fk FOREIGN KEY (org_id) REFERENCES public.data_dir_firms(org_id);

ALTER TABLE ONLY public.intake_attachments
    ADD CONSTRAINT intake_attachments_task_id_intake_tasks_id_fk FOREIGN KEY (task_id) REFERENCES public.intake_tasks(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.intake_task_notes
    ADD CONSTRAINT intake_task_notes_org_id_orgs_clerk_org_id_fk FOREIGN KEY (org_id) REFERENCES public.data_dir_firms(org_id);

ALTER TABLE ONLY public.intake_task_notes
    ADD CONSTRAINT intake_task_notes_task_id_intake_tasks_id_fk FOREIGN KEY (task_id) REFERENCES public.intake_tasks(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.intake_tasks
    ADD CONSTRAINT intake_tasks_endpoint_id_intake_endpoints_id_fk FOREIGN KEY (endpoint_id) REFERENCES public.data_dir_task_sources(endpoint_id) ON DELETE SET NULL;

ALTER TABLE ONLY public.intake_tasks
    ADD CONSTRAINT intake_tasks_org_id_orgs_clerk_org_id_fk FOREIGN KEY (org_id) REFERENCES public.data_dir_firms(org_id);

ALTER TABLE ONLY public.intake_tasks
    ADD CONSTRAINT intake_tasks_project_id_projects_id_fk FOREIGN KEY (project_id) REFERENCES public.projects(id);

ALTER TABLE ONLY public.intake_tasks
    ADD CONSTRAINT intake_tasks_submission_id_intake_submissions_id_fk FOREIGN KEY (submission_id) REFERENCES public.data_dir_submissions(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.native_link_receipts
    ADD CONSTRAINT native_link_receipts_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.data_dir_firms(org_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.native_record_links
    ADD CONSTRAINT native_record_links_org_id_fkey FOREIGN KEY (org_id) REFERENCES public.data_dir_firms(org_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.native_record_links
    ADD CONSTRAINT native_record_links_org_id_record_id_fkey FOREIGN KEY (org_id, record_id) REFERENCES public.back_office_records(org_id, id) ON DELETE CASCADE;

ALTER TABLE ONLY public.org_policies
    ADD CONSTRAINT org_policies_org_id_orgs_clerk_org_id_fk FOREIGN KEY (org_id) REFERENCES public.data_dir_firms(org_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.org_policy_revisions
    ADD CONSTRAINT org_policy_revisions_org_id_org_policies_org_id_fk FOREIGN KEY (org_id) REFERENCES public.org_policies(org_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.org_policy_secrets
    ADD CONSTRAINT org_policy_secrets_org_id_org_policies_org_id_fk FOREIGN KEY (org_id) REFERENCES public.org_policies(org_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.org_storage_connections
    ADD CONSTRAINT org_storage_connections_org_id_orgs_clerk_org_id_fk FOREIGN KEY (org_id) REFERENCES public.data_dir_firms(org_id);

ALTER TABLE ONLY public.project_blob_chunks
    ADD CONSTRAINT project_blob_chunks_project_id_projects_id_fk FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.project_calendar_history
    ADD CONSTRAINT project_calendar_history_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.project_calendars
    ADD CONSTRAINT project_calendars_project_id_fkey FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.project_file_removals
    ADD CONSTRAINT project_file_removals_project_id_projects_id_fk FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.project_files
    ADD CONSTRAINT project_files_project_id_projects_id_fk FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.project_members
    ADD CONSTRAINT project_members_project_id_projects_id_fk FOREIGN KEY (project_id) REFERENCES public.projects(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.projects
    ADD CONSTRAINT projects_org_id_orgs_clerk_org_id_fk FOREIGN KEY (org_id) REFERENCES public.data_dir_firms(org_id);

ALTER TABLE public.back_office_audit ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.back_office_files ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.back_office_models ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.back_office_operations ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.back_office_records ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.back_office_revision_entries ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.back_office_revision_keys ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.back_office_revision_pending ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.back_office_revision_state_nonces ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.back_office_revision_streams ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.calendar_feeds ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.calendar_reminder_deliveries ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.calendar_reminders ENABLE ROW LEVEL SECURITY;

CREATE POLICY capture_insert ON public.object_deletions FOR INSERT WITH CHECK (pg_has_role(CURRENT_USER, 'legalwork_service'::name, 'MEMBER'::text));

ALTER TABLE public.desktop_settings ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.hub_items ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.hub_secrets ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.intake_attachments ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.intake_task_notes ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.intake_tasks ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.native_link_receipts ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.native_record_links ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.object_deletions ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.org_policies ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.org_policy_revisions ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.org_policy_secrets ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.org_storage_connections ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.project_blob_chunks ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.project_calendar_history ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.project_calendars ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.project_file_removals ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.project_files ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.project_members ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.projects ENABLE ROW LEVEL SECURITY;

CREATE POLICY service_access ON public.back_office_audit TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.back_office_files TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.back_office_models TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.back_office_operations TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.back_office_records TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.back_office_revision_entries TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.back_office_revision_keys TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.back_office_revision_pending TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.back_office_revision_state_nonces TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.back_office_revision_streams TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.calendar_feeds TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.calendar_reminder_deliveries TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.calendar_reminders TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.desktop_settings TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.hub_items TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.hub_secrets TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.intake_attachments TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.intake_task_notes TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.intake_tasks TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.native_link_receipts TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.native_record_links TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.object_deletions TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.org_policies TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.org_policy_revisions TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.org_policy_secrets TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.org_storage_connections TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.project_blob_chunks TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.project_calendar_history TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.project_calendars TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.project_file_removals TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.project_files TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.project_members TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY service_access ON public.projects TO legalwork_service USING (true) WITH CHECK (true);

CREATE POLICY tenant_isolation ON public.back_office_audit TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));

CREATE POLICY tenant_isolation ON public.back_office_files TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));

CREATE POLICY tenant_isolation ON public.back_office_models TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));

CREATE POLICY tenant_isolation ON public.back_office_operations TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));

CREATE POLICY tenant_isolation ON public.back_office_records TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));

CREATE POLICY tenant_isolation ON public.back_office_revision_entries TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));

CREATE POLICY tenant_isolation ON public.back_office_revision_keys TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));

CREATE POLICY tenant_isolation ON public.back_office_revision_pending TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));

CREATE POLICY tenant_isolation ON public.back_office_revision_state_nonces TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));

CREATE POLICY tenant_isolation ON public.back_office_revision_streams TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));

CREATE POLICY tenant_isolation ON public.calendar_feeds TO legalwork_tenant USING (((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)) AND ((project_id IS NULL) OR (EXISTS ( SELECT 1
   FROM public.projects parent
  WHERE ((parent.id = calendar_feeds.project_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)))))))) WITH CHECK (((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)) AND ((project_id IS NULL) OR (EXISTS ( SELECT 1
   FROM public.projects parent
  WHERE ((parent.id = calendar_feeds.project_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))))))));

CREATE POLICY tenant_isolation ON public.calendar_reminder_deliveries TO legalwork_tenant USING ((EXISTS ( SELECT 1
   FROM public.calendar_reminders parent
  WHERE (parent.key = calendar_reminder_deliveries.key)))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.calendar_reminders parent
  WHERE (parent.key = calendar_reminder_deliveries.key))));

CREATE POLICY tenant_isolation ON public.calendar_reminders TO legalwork_tenant USING ((EXISTS ( SELECT 1
   FROM public.projects parent
  WHERE ((parent.id = calendar_reminders.project_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.projects parent
  WHERE ((parent.id = calendar_reminders.project_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))))));

CREATE POLICY tenant_isolation ON public.desktop_settings TO legalwork_tenant USING (((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)) AND (user_id = NULLIF(current_setting('app.user_id'::text, true), ''::text)))) WITH CHECK (((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)) AND (user_id = NULLIF(current_setting('app.user_id'::text, true), ''::text))));

CREATE POLICY tenant_isolation ON public.hub_items TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));

CREATE POLICY tenant_isolation ON public.hub_secrets TO legalwork_tenant USING (((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)) AND (EXISTS ( SELECT 1
   FROM public.hub_items parent
  WHERE ((parent.id = hub_secrets.hub_item_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))))))) WITH CHECK (((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)) AND (EXISTS ( SELECT 1
   FROM public.hub_items parent
  WHERE ((parent.id = hub_secrets.hub_item_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)))))));

CREATE POLICY tenant_isolation ON public.intake_attachments TO legalwork_tenant USING ((EXISTS ( SELECT 1
   FROM public.intake_tasks parent
  WHERE ((parent.id = intake_attachments.task_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.intake_tasks parent
  WHERE ((parent.id = intake_attachments.task_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))))));

CREATE POLICY tenant_isolation ON public.intake_task_notes TO legalwork_tenant USING (((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)) AND (EXISTS ( SELECT 1
   FROM public.intake_tasks parent
  WHERE ((parent.id = intake_task_notes.task_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))))))) WITH CHECK (((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)) AND (EXISTS ( SELECT 1
   FROM public.intake_tasks parent
  WHERE ((parent.id = intake_task_notes.task_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)))))));

CREATE POLICY tenant_isolation ON public.intake_tasks TO legalwork_tenant USING (((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)) AND ((endpoint_id IS NULL) OR (EXISTS ( SELECT 1
   FROM public.data_dir_task_sources parent
  WHERE ((parent.endpoint_id = intake_tasks.endpoint_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)))))) AND ((submission_id IS NULL) OR (EXISTS ( SELECT 1
   FROM public.data_dir_submissions parent
  WHERE ((parent.id = intake_tasks.submission_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)))))) AND ((project_id IS NULL) OR (EXISTS ( SELECT 1
   FROM public.projects parent
  WHERE ((parent.id = intake_tasks.project_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)))))))) WITH CHECK (((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)) AND ((endpoint_id IS NULL) OR (EXISTS ( SELECT 1
   FROM public.data_dir_task_sources parent
  WHERE ((parent.endpoint_id = intake_tasks.endpoint_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)))))) AND ((submission_id IS NULL) OR (EXISTS ( SELECT 1
   FROM public.data_dir_submissions parent
  WHERE ((parent.id = intake_tasks.submission_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)))))) AND ((project_id IS NULL) OR (EXISTS ( SELECT 1
   FROM public.projects parent
  WHERE ((parent.id = intake_tasks.project_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))))))));

CREATE POLICY tenant_isolation ON public.native_link_receipts TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));

CREATE POLICY tenant_isolation ON public.native_record_links TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));

CREATE POLICY tenant_isolation ON public.org_policies TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));

CREATE POLICY tenant_isolation ON public.org_policy_revisions TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));

CREATE POLICY tenant_isolation ON public.org_policy_secrets TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));

CREATE POLICY tenant_isolation ON public.org_storage_connections TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));

CREATE POLICY tenant_isolation ON public.project_blob_chunks TO legalwork_tenant USING ((EXISTS ( SELECT 1
   FROM public.projects parent
  WHERE ((parent.id = project_blob_chunks.project_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.projects parent
  WHERE ((parent.id = project_blob_chunks.project_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))))));

CREATE POLICY tenant_isolation ON public.project_calendar_history TO legalwork_tenant USING ((EXISTS ( SELECT 1
   FROM public.projects parent
  WHERE ((parent.id = project_calendar_history.project_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.projects parent
  WHERE ((parent.id = project_calendar_history.project_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))))));

CREATE POLICY tenant_isolation ON public.project_calendars TO legalwork_tenant USING ((EXISTS ( SELECT 1
   FROM public.projects parent
  WHERE ((parent.id = project_calendars.project_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.projects parent
  WHERE ((parent.id = project_calendars.project_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))))));

CREATE POLICY tenant_isolation ON public.project_file_removals TO legalwork_tenant USING ((EXISTS ( SELECT 1
   FROM public.projects parent
  WHERE ((parent.id = project_file_removals.project_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.projects parent
  WHERE ((parent.id = project_file_removals.project_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))))));

CREATE POLICY tenant_isolation ON public.project_files TO legalwork_tenant USING ((EXISTS ( SELECT 1
   FROM public.projects parent
  WHERE ((parent.id = project_files.project_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.projects parent
  WHERE ((parent.id = project_files.project_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))))));

CREATE POLICY tenant_isolation ON public.project_members TO legalwork_tenant USING ((EXISTS ( SELECT 1
   FROM public.projects parent
  WHERE ((parent.id = project_members.project_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM public.projects parent
  WHERE ((parent.id = project_members.project_id) AND (parent.org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))))));

CREATE POLICY tenant_isolation ON public.projects TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));

REVOKE ALL ON FUNCTION public.back_office_revision_append_guard() FROM PUBLIC;

REVOKE ALL ON FUNCTION public.back_office_revision_nonce_cache() FROM PUBLIC;

REVOKE ALL ON FUNCTION public.capture_object_deletion() FROM PUBLIC;

REVOKE ALL ON FUNCTION public.erase_moved_firm_back_office(firm text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.erase_moved_firm_back_office(firm text) TO legalwork_service;

REVOKE ALL ON FUNCTION public.firm_data_erasable(firm text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.firm_data_erasable(firm text) TO legalwork_tenant;
GRANT EXECUTE ON FUNCTION public.firm_data_erasable(firm text) TO legalwork_service;

GRANT SELECT ON TABLE public.back_office_audit TO legalwork_tenant;
GRANT SELECT ON TABLE public.back_office_audit TO legalwork_service;

GRANT SELECT,USAGE ON SEQUENCE public.back_office_audit_id_seq TO legalwork_tenant;
GRANT SELECT,USAGE ON SEQUENCE public.back_office_audit_id_seq TO legalwork_service;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.back_office_files TO legalwork_tenant;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.back_office_files TO legalwork_service;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.back_office_models TO legalwork_tenant;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.back_office_models TO legalwork_service;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.back_office_operations TO legalwork_tenant;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.back_office_operations TO legalwork_service;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.back_office_records TO legalwork_tenant;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.back_office_records TO legalwork_service;

GRANT SELECT,INSERT ON TABLE public.back_office_revision_entries TO legalwork_tenant;
GRANT SELECT,INSERT ON TABLE public.back_office_revision_entries TO legalwork_service;

GRANT SELECT,INSERT ON TABLE public.back_office_revision_keys TO legalwork_tenant;
GRANT SELECT,INSERT ON TABLE public.back_office_revision_keys TO legalwork_service;

GRANT SELECT,INSERT,DELETE ON TABLE public.back_office_revision_pending TO legalwork_tenant;
GRANT SELECT,INSERT,DELETE ON TABLE public.back_office_revision_pending TO legalwork_service;

GRANT SELECT,USAGE ON SEQUENCE public.back_office_revision_pending_id_seq TO legalwork_tenant;
GRANT SELECT,USAGE ON SEQUENCE public.back_office_revision_pending_id_seq TO legalwork_service;

GRANT SELECT ON TABLE public.back_office_revision_state_nonces TO legalwork_tenant;
GRANT SELECT ON TABLE public.back_office_revision_state_nonces TO legalwork_service;

GRANT SELECT,INSERT ON TABLE public.back_office_revision_streams TO legalwork_tenant;
GRANT SELECT,INSERT ON TABLE public.back_office_revision_streams TO legalwork_service;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.calendar_feeds TO legalwork_service;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.calendar_feeds TO legalwork_tenant;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.calendar_reminder_deliveries TO legalwork_service;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.calendar_reminder_deliveries TO legalwork_tenant;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.calendar_reminders TO legalwork_service;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.calendar_reminders TO legalwork_tenant;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.desktop_settings TO legalwork_service;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.desktop_settings TO legalwork_tenant;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.hub_items TO legalwork_service;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.hub_items TO legalwork_tenant;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.hub_secrets TO legalwork_service;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.hub_secrets TO legalwork_tenant;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.intake_attachments TO legalwork_service;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.intake_attachments TO legalwork_tenant;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.intake_task_notes TO legalwork_service;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.intake_task_notes TO legalwork_tenant;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.intake_tasks TO legalwork_service;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.intake_tasks TO legalwork_tenant;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.native_link_receipts TO legalwork_tenant;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.native_link_receipts TO legalwork_service;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.native_record_links TO legalwork_tenant;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.native_record_links TO legalwork_service;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.object_deletions TO legalwork_service;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.org_policies TO legalwork_service;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.org_policies TO legalwork_tenant;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.org_policy_revisions TO legalwork_service;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.org_policy_revisions TO legalwork_tenant;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.org_policy_secrets TO legalwork_service;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.org_policy_secrets TO legalwork_tenant;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.org_storage_connections TO legalwork_service;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.org_storage_connections TO legalwork_tenant;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.project_blob_chunks TO legalwork_service;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.project_blob_chunks TO legalwork_tenant;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.project_calendar_history TO legalwork_service;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.project_calendar_history TO legalwork_tenant;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.project_calendars TO legalwork_service;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.project_calendars TO legalwork_tenant;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.project_file_removals TO legalwork_service;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.project_file_removals TO legalwork_tenant;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.project_files TO legalwork_service;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.project_files TO legalwork_tenant;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.project_members TO legalwork_service;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.project_members TO legalwork_tenant;

GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.projects TO legalwork_service;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.projects TO legalwork_tenant;

RESET check_function_bodies;

-- --- Directory row security ------------------------------------------------------
DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['data_dir_firms', 'data_dir_users', 'data_dir_members', 'data_dir_task_sources', 'data_dir_task_settings', 'data_dir_submissions'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC', table_name);
    EXECUTE format('CREATE POLICY service_access ON public.%I FOR ALL TO legalwork_service USING (true) WITH CHECK (true)', table_name);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO legalwork_service', table_name);
    EXECUTE format('GRANT SELECT ON public.%I TO legalwork_tenant', table_name);
  END LOOP;
END $$;
CREATE POLICY tenant_isolation ON public.data_dir_firms FOR SELECT TO legalwork_tenant
  USING (org_id = nullif(current_setting('app.org_id', true), ''));
CREATE POLICY tenant_isolation ON public.data_dir_members FOR SELECT TO legalwork_tenant
  USING (org_id = nullif(current_setting('app.org_id', true), ''));
CREATE POLICY tenant_isolation ON public.data_dir_task_sources FOR SELECT TO legalwork_tenant
  USING (org_id = nullif(current_setting('app.org_id', true), ''));
CREATE POLICY tenant_isolation ON public.data_dir_task_settings FOR SELECT TO legalwork_tenant
  USING (org_id = nullif(current_setting('app.org_id', true), ''));
CREATE POLICY tenant_isolation ON public.data_dir_submissions FOR SELECT TO legalwork_tenant
  USING (org_id = nullif(current_setting('app.org_id', true), ''));
-- People keep their names after they leave, so old tasks and notes still show them.
CREATE POLICY tenant_isolation ON public.data_dir_users FOR SELECT TO legalwork_tenant USING (true);

-- --- The data service's own state (service role only) ---------------------------
-- Its own Ed25519 key, made at the first start: Eigenwelt knows the data
-- service by it, and it signs every call. The private half is sealed with
-- HUB_SECRET_ENC_KEY, so a restored database is the same data service.
CREATE TABLE public.data_service_identity (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  public_key text NOT NULL,
  private_key jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- Its connection with Eigenwelt: the firm, where to reach the platform, and
-- whom to trust for the firm's data tokens.
CREATE TABLE public.data_service_state (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  org_id text NOT NULL REFERENCES public.data_dir_firms(org_id),
  platform_url text NOT NULL,
  issuer text NOT NULL,
  jwks_url text NOT NULL,
  platform_origin text NOT NULL,
  -- The approval it is connected under (an enrollment id); it names it in every call.
  connection_id uuid,
  -- Made with this database and never changed: LegalWork tells another copy of
  -- the firm's data (a new, empty one) by it and fills its gaps from members' copies.
  dataset_id uuid NOT NULL DEFAULT gen_random_uuid(),
  status text NOT NULL CHECK (status IN ('moving', 'active', 'disabled')),
  plan jsonb NOT NULL DEFAULT '{}'::jsonb,
  directory_hash text,
  -- Where a copy of the firm's hosted data stands: the table and offset reached.
  move_progress jsonb,
  -- What the latest poll said about updates, so every replica answers the firm's
  -- updater alike, and what the updater last reported to any of them (updates/updater-api.ts).
  update_answer jsonb,
  updater_status jsonb,
  paired_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- Members whose data tokens issued before the instant no longer count, as
-- Eigenwelt last reported them; kept so a restart refuses them at once.
CREATE TABLE public.data_service_revocations (
  user_id text PRIMARY KEY,
  revoked_before timestamptz NOT NULL
);
DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['data_service_identity', 'data_service_state', 'data_service_revocations'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, legalwork_tenant', table_name);
    EXECUTE format('CREATE POLICY service_access ON public.%I FOR ALL TO legalwork_service USING (true) WITH CHECK (true)', table_name);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO legalwork_service', table_name);
  END LOOP;
END $$;
