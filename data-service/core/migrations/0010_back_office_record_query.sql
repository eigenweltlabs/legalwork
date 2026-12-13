-- The record query (LegalWork docs/back-office.md, "Record query"): one type's
-- records in id order, for POST /api/back-office/query, which reads a type in
-- batches by id. Nothing is rewritten; the index is built from the rows there.
--
-- Going back: the previous version ignores the index. To remove it:
-- DROP INDEX public.back_office_record_index_object_record.
CREATE INDEX IF NOT EXISTS back_office_record_index_object_record ON public.back_office_record_index USING btree (org_id, object_id, record_id);
