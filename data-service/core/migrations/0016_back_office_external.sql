-- Records from another system (LegalWork docs/back-office.md, "Records from other
-- systems"): a firm's matters (and clients) marked `external` in its model are an
-- index of a practice-management system's records, kept by passes over the source.
-- Structure only: the firm's code (back-office/external.ts) writes the records,
-- in the signed history; these tables are not signed and hold no record content.
--
-- * back_office_external_sources: the access key of a source the firm's server
--   calls (runner "firm") and the address it was entered for, sealed with the
--   firm's key ring (secrets/crypto.ts, bound to `external:<source_key>`, the
--   address and `updated_by`); never returned. A source the office computers
--   call has no row: each computer keeps its own key.
-- * back_office_external_records: which record of ours each of their records is,
--   which pass last saw it (`seen_pass`: the pass's number, never a clock,
--   decides what a full pass removes), and whether a change of it waits for a
--   pass by someone who may read it (`waiting`). A record that goes takes its
--   row with it.
-- * back_office_external_passes: one pass at a time per source and type, by
--   lease (`lease_until`), numbered (`number`), and what the last ones did: when
--   the last one ended (`ended_at`), the full pass whose removals are held
--   (`held_pass`, `held_removals`); for the firm runner, where
--   its pass is at the source (`cursor`) and which request runs it now (`slice_until`).
--
-- New tables only: no function, trigger or policy of an earlier migration changes.
--
-- Going back: drop the three tables. Records keep their `external:` source
-- markers and stay ordinary records.

CREATE TABLE public.back_office_external_sources (
    org_id text NOT NULL REFERENCES public.data_dir_firms(org_id) ON DELETE CASCADE,
    source_key uuid NOT NULL,
    address text NOT NULL,
    ciphertext text NOT NULL,
    iv text NOT NULL,
    auth_tag text NOT NULL,
    key_version integer NOT NULL,
    updated_by text NOT NULL,
    updated_at timestamp with time zone NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, source_key)
);

CREATE TABLE public.back_office_external_records (
    org_id text NOT NULL,
    source_key uuid NOT NULL,
    object_id text NOT NULL,
    external_id text NOT NULL,
    record_id uuid NOT NULL,
    seen_pass bigint NOT NULL,
    waiting boolean NOT NULL DEFAULT false,
    PRIMARY KEY (org_id, source_key, object_id, external_id),
    UNIQUE (org_id, record_id),
    FOREIGN KEY (org_id, record_id) REFERENCES public.back_office_records(org_id, id) ON DELETE CASCADE
);

CREATE TABLE public.back_office_external_passes (
    org_id text NOT NULL REFERENCES public.data_dir_firms(org_id) ON DELETE CASCADE,
    source_key uuid NOT NULL,
    object_id text NOT NULL,
    pass_id uuid,
    number bigint NOT NULL DEFAULT 0,
    "full" boolean NOT NULL DEFAULT false,
    started_at timestamp with time zone,
    lease_until timestamp with time zone,
    ended_at timestamp with time zone,
    slice_until timestamp with time zone,
    cursor text,
    last_completed_start timestamp with time zone,
    last_full_at timestamp with time zone,
    problem text,
    problem_at timestamp with time zone,
    held_removals integer,
    held_pass bigint,
    PRIMARY KEY (org_id, source_key, object_id)
);

ALTER TABLE public.back_office_external_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY public.back_office_external_sources FORCE ROW LEVEL SECURITY;
CREATE POLICY service_access ON public.back_office_external_sources TO legalwork_service USING (true) WITH CHECK (true);
CREATE POLICY tenant_isolation ON public.back_office_external_sources TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.back_office_external_sources TO legalwork_tenant;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.back_office_external_sources TO legalwork_service;

ALTER TABLE public.back_office_external_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY public.back_office_external_records FORCE ROW LEVEL SECURITY;
CREATE POLICY service_access ON public.back_office_external_records TO legalwork_service USING (true) WITH CHECK (true);
CREATE POLICY tenant_isolation ON public.back_office_external_records TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.back_office_external_records TO legalwork_tenant;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.back_office_external_records TO legalwork_service;

ALTER TABLE public.back_office_external_passes ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY public.back_office_external_passes FORCE ROW LEVEL SECURITY;
CREATE POLICY service_access ON public.back_office_external_passes TO legalwork_service USING (true) WITH CHECK (true);
CREATE POLICY tenant_isolation ON public.back_office_external_passes TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.back_office_external_passes TO legalwork_tenant;
GRANT SELECT,INSERT,DELETE,UPDATE ON TABLE public.back_office_external_passes TO legalwork_service;
