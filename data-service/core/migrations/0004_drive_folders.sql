-- LegalWork storage's folders, shared like projects: a folder is a row of its
-- own kind in `projects`, with its loose files in `project_files`. Folders and
-- projects sit in a folder (`parent_id`), and whoever may see a folder sees
-- what is in it. A grant has a role: viewers read, editors also write,
-- managers also change who has access.
ALTER TABLE public.projects DROP CONSTRAINT projects_kind_check;
ALTER TABLE public.projects ADD CONSTRAINT projects_kind_check CHECK ((kind = ANY (ARRAY['project'::text, 'wiki'::text, 'folder'::text])));
ALTER TABLE public.projects ADD COLUMN parent_id uuid REFERENCES public.projects(id) ON DELETE SET NULL;
ALTER TABLE public.projects ADD COLUMN org_role text DEFAULT 'editor'::text NOT NULL;
ALTER TABLE public.projects ADD CONSTRAINT projects_org_role_check CHECK ((org_role = ANY (ARRAY['viewer'::text, 'editor'::text, 'manager'::text])));
CREATE INDEX projects_parent ON public.projects USING btree (parent_id);
ALTER TABLE public.project_members ADD COLUMN role text DEFAULT 'editor'::text NOT NULL;
ALTER TABLE public.project_members ADD CONSTRAINT project_members_role_check CHECK ((role = ANY (ARRAY['viewer'::text, 'editor'::text, 'manager'::text])));
