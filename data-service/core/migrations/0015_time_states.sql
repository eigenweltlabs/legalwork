-- Billing state in its own table (LegalWork docs/back-office.md, "Timesheet"): what the firm's
-- timesheet kept in hidden keys of a record's JSON moves to back_office_time_states, one row per
-- record, so that time entries and invoices are found by worker, matter, date and number.
--
-- * kind `entry`: a time entry's `timesheet` (worker, matter, project, date, status in columns);
--   `invoice`: an issued invoice's `issuedInvoice` and `invoiceCreateDigest` (number, matter,
--   date); `policy`: a billing rule's `timePolicy`; `sequence`: the firm's last invoice number
--   (one row, no record; numeric, as JavaScript read the old sequence record: NaN and Infinity too). `data` holds the former keys verbatim, so a record's JSON with them
--   is what the firm read before. A row of a record has the record's id.
-- * Signed: back_office_time_state_capture() is 0000's back_office_revision_capture() word for
--   word, with entity type `timesheet`; 0011's commit guard on the pending revision covers it.
-- * A time entry is found by its booking's request id (`groupId`, back_office_time_states_group) and
--   its suggestion's digest (`proposalDigest`, back_office_time_states_proposal): a window of bookings.
-- * Numbers the firm issues are unique per firm (back_office_time_states_number); a move
--   gives an issued invoice its number there only when no other row has it, so invoices a
--   firm already had under one number move as they are.
-- * back_office_invoice_numbers counts the firm's invoices by number, as the timesheet has read
--   them since it numbered invoices (back_office_invoice_number(): a string `invoiceNumber`,
--   JavaScript's trim, then digits only; out of range as 0), kept by a trigger on back_office_records over every
--   write: issuing reads whether a number is shared or out of range, and the highest, there.
-- * The rows are moved by the firm's code (back-office/time-states.ts, backfill `timeStates`),
--   in signed batches; until a record is moved its keys are read as before.
--
-- Going back: code before this migration reads only the keys and does not know the signed
-- `timesheet` entries: once any row was written here it finds the firm's projection changed
-- and stops its Back Office. Do not run older code then. To remove the change before that:
-- drop the triggers back_office_time_state_capture and back_office_invoice_numbers, the functions
-- back_office_time_state_capture(), back_office_invoice_numbered() and back_office_invoice_number(jsonb),
-- and the tables back_office_time_states and back_office_invoice_numbers.

CREATE TABLE public.back_office_time_states (
    org_id text NOT NULL REFERENCES public.data_dir_firms(org_id) ON DELETE CASCADE,
    id uuid NOT NULL,
    kind text NOT NULL,
    record_id uuid,
    worker_id text,
    matter_id text,
    project_id text,
    service_date date,
    status text,
    number numeric,
    data jsonb NOT NULL,
    revision integer NOT NULL,
    PRIMARY KEY (org_id, id),
    FOREIGN KEY (org_id, record_id) REFERENCES public.back_office_records(org_id, id) ON DELETE CASCADE,
    CONSTRAINT back_office_time_states_kind CHECK (kind IN ('entry', 'invoice', 'policy', 'sequence')),
    CONSTRAINT back_office_time_states_record CHECK (CASE WHEN kind = 'sequence' THEN record_id IS NULL ELSE record_id = id END)
);
CREATE INDEX back_office_time_states_worker ON public.back_office_time_states USING btree (org_id, worker_id, service_date);
CREATE INDEX back_office_time_states_matter ON public.back_office_time_states USING btree (org_id, matter_id, service_date);
CREATE INDEX back_office_time_states_group ON public.back_office_time_states USING btree (org_id, ((data #>> '{timesheet,entry,groupId}'))) WHERE kind = 'entry';
CREATE INDEX back_office_time_states_proposal ON public.back_office_time_states USING btree (org_id, ((data #>> '{timesheet,entry,proposalDigest}'))) WHERE kind = 'entry';
CREATE UNIQUE INDEX back_office_time_states_number ON public.back_office_time_states USING btree (org_id, number) WHERE kind = 'invoice';

-- As back_office_revision_capture() (0000), word for word, but for the kind `timesheet` and the row's id as target.
CREATE FUNCTION public.back_office_time_state_capture() RETURNS trigger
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
  kind := 'timesheet';
  target := COALESCE(next_row->>'id',previous_row->>'id');
  INSERT INTO public.back_office_revision_pending(org_id,transaction_id,entity_type,entity_id,previous_data,next_data,actor,action,model_revision)
    VALUES(firm,txid_current(),kind,target,previous_row-'org_id',next_row-'org_id',actor_value,
      COALESCE(nullif(current_setting('app.back_office_action',true),''),kind||'.'||lower(TG_OP)),
      COALESCE((next_row->'data'->>'schemaRevision')::integer,(SELECT revision FROM public.back_office_models WHERE org_id=firm),0));
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER back_office_time_state_capture AFTER INSERT OR DELETE OR UPDATE ON public.back_office_time_states FOR EACH ROW EXECUTE FUNCTION public.back_office_time_state_capture();

REVOKE ALL ON FUNCTION public.back_office_time_state_capture() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.back_office_time_state_capture() TO legalwork_tenant;
GRANT EXECUTE ON FUNCTION public.back_office_time_state_capture() TO legalwork_service;

-- An invoice's number as the timesheet counts it: its `invoiceNumber` when a string, trimmed of
-- what JavaScript's String.prototype.trim removes (white space and line terminators), when
-- then only ASCII digits; else none. A number JavaScript does not read as a whole number from 1 to
-- the largest safe integer (0, past it, or longer than 16 digits without leading zeros) is 0: one
-- invalid number of bounded size, whatever its length.
CREATE FUNCTION public.back_office_invoice_number(data jsonb) RETURNS numeric
    LANGUAGE sql IMMUTABLE
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
  SELECT CASE WHEN t !~ '^[0-9]+$' THEN NULL WHEN length(d) NOT BETWEEN 1 AND 16 THEN 0 WHEN d::numeric > 9007199254740991 THEN 0 ELSE d::numeric END
  FROM (SELECT t, ltrim(t, '0') AS d FROM (SELECT btrim(
    CASE WHEN jsonb_typeof(data->'values'->'invoiceNumber') = 'string' THEN data->'values'->>'invoiceNumber' ELSE '' END,
    U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF') AS t) s) n
$$;

-- The firm's invoices by number (back_office_invoice_number), how many have it.
CREATE TABLE public.back_office_invoice_numbers (
    org_id text NOT NULL REFERENCES public.data_dir_firms(org_id) ON DELETE CASCADE,
    number numeric NOT NULL,
    invoices integer NOT NULL CHECK (invoices > 0),
    PRIMARY KEY (org_id, number)
);
CREATE INDEX back_office_invoice_numbers_shared ON public.back_office_invoice_numbers USING btree (org_id) WHERE invoices > 1;

CREATE FUNCTION public.back_office_invoice_numbered() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog', 'pg_temp'
    AS $$
DECLARE previous_number numeric; next_number numeric;
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.object_id = 'invoices' THEN previous_number := public.back_office_invoice_number(OLD.data); END IF;
  IF TG_OP <> 'DELETE' AND NEW.object_id = 'invoices' THEN next_number := public.back_office_invoice_number(NEW.data); END IF;
  IF previous_number IS NOT DISTINCT FROM next_number THEN RETURN NULL; END IF;
  IF previous_number IS NOT NULL THEN
    DELETE FROM public.back_office_invoice_numbers WHERE org_id = OLD.org_id AND number = previous_number AND invoices = 1;
    IF NOT FOUND THEN
      UPDATE public.back_office_invoice_numbers SET invoices = invoices - 1 WHERE org_id = OLD.org_id AND number = previous_number;
    END IF;
  END IF;
  IF next_number IS NOT NULL THEN
    INSERT INTO public.back_office_invoice_numbers (org_id, number, invoices) VALUES (NEW.org_id, next_number, 1)
      ON CONFLICT (org_id, number) DO UPDATE SET invoices = public.back_office_invoice_numbers.invoices + 1;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER back_office_invoice_numbers AFTER INSERT OR DELETE OR UPDATE ON public.back_office_records FOR EACH ROW EXECUTE FUNCTION public.back_office_invoice_numbered();

-- A firm's numbers from before this migration: counted once, under its revision lock, when its
-- invoice sequence is made (back-office/time-states.ts); until then nothing reads them.

REVOKE ALL ON FUNCTION public.back_office_invoice_number(jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.back_office_invoice_number(jsonb) TO legalwork_tenant;
GRANT EXECUTE ON FUNCTION public.back_office_invoice_number(jsonb) TO legalwork_service;
REVOKE ALL ON FUNCTION public.back_office_invoice_numbered() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.back_office_invoice_numbered() TO legalwork_tenant;
GRANT EXECUTE ON FUNCTION public.back_office_invoice_numbered() TO legalwork_service;

-- --- Row security and grants, as for every firm-data table ---

ALTER TABLE public.back_office_time_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY public.back_office_time_states FORCE ROW LEVEL SECURITY;
CREATE POLICY service_access ON public.back_office_time_states TO legalwork_service USING (true) WITH CHECK (true);
CREATE POLICY tenant_isolation ON public.back_office_time_states TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));
GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public.back_office_time_states TO legalwork_tenant;
GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public.back_office_time_states TO legalwork_service;

ALTER TABLE public.back_office_invoice_numbers ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY public.back_office_invoice_numbers FORCE ROW LEVEL SECURITY;
CREATE POLICY service_access ON public.back_office_invoice_numbers TO legalwork_service USING (true) WITH CHECK (true);
CREATE POLICY tenant_isolation ON public.back_office_invoice_numbers TO legalwork_tenant USING ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text))) WITH CHECK ((org_id = NULLIF(current_setting('app.org_id'::text, true), ''::text)));
GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public.back_office_invoice_numbers TO legalwork_tenant;
GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public.back_office_invoice_numbers TO legalwork_service;
