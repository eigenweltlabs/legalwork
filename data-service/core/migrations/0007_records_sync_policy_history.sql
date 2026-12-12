-- The firm's record sync switch `records.sync` (LegalWork docs/project-sync.md,
-- "The firm's sync switch") also turns Back Office sync on or off, so a change of
-- it enters the signed history as a permission change, like the `backOffice.*`
-- keys (entity `policy`/`permissions`, action `policy.permissions`). Only the
-- keys this function captures change; nothing else.
--
-- No data is rewritten. A firm whose policy already holds `records.sync` has its
-- next `policy.permissions` revision show the key as added.
--
-- Going back: the previous version's function, from 0000_init.sql, without
-- `OR key = 'records.sync'`.
CREATE OR REPLACE FUNCTION public.back_office_revision_policy_capture() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE previous_entries jsonb := '{}'::jsonb; next_entries jsonb := '{}'::jsonb; firm text; actor_value jsonb;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    firm := OLD.org_id;
    SELECT COALESCE(jsonb_object_agg(key,value),'{}'::jsonb) INTO previous_entries FROM jsonb_each(OLD.entries) WHERE key LIKE 'backOffice.%' OR key = 'records.sync';
  END IF;
  IF TG_OP <> 'DELETE' THEN
    firm := NEW.org_id;
    SELECT COALESCE(jsonb_object_agg(key,value),'{}'::jsonb) INTO next_entries FROM jsonb_each(NEW.entries) WHERE key LIKE 'backOffice.%' OR key = 'records.sync';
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
