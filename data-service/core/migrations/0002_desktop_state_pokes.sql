-- Pokes for the desktop state (the platform's GET /api/desktop/state): a
-- change of a member's desktop settings or of the firm's team storage pokes
-- the firm's connected machines on /api/sync/events with `{"settings":true}`
-- or `{"storage":true}`; each asks the state for that part with `since` and
-- gets it only if it changed for that member. Like every poke it names only
-- the firm and the kind, on commit only. Machines that do not know a kind
-- ignore it. Eigenwelt's platform adds the same triggers in its own migration.
--
-- Going back: the previous version ignores these kinds. To remove them:
--   DROP TRIGGER IF EXISTS desktop_settings_sync_poke ON public.desktop_settings;
--   DROP TRIGGER IF EXISTS org_storage_connections_sync_poke ON public.org_storage_connections;
CREATE TRIGGER desktop_settings_sync_poke AFTER INSERT OR DELETE OR UPDATE ON public.desktop_settings
  FOR EACH ROW EXECUTE FUNCTION public.eigenwelt_sync_poke('settings');
CREATE TRIGGER org_storage_connections_sync_poke AFTER INSERT OR DELETE OR UPDATE ON public.org_storage_connections
  FOR EACH ROW EXECUTE FUNCTION public.eigenwelt_sync_poke('storage');
