-- Manual recovery only. Switch clients to the previous readers before removing RPCs.
-- Apply each needed section separately as a new forward migration after checking drift.
-- Never reopen anonymous access to the employee directory during a performance rollback.

-- A. Restore the two original audit SELECT policies from the pre-deployment catalog.
begin;
set local lock_timeout = '1s';
set local search_path = pg_catalog, public;
create policy audit_read_permission on public.audit_events as permissive
  for select to authenticated using (((auth_role(( SELECT auth.uid() AS uid)) <> 'admin'::text) AND has_permission(( SELECT auth.uid() AS uid), 'audit.read'::text)));
alter policy audit_read_scoped on public.audit_events using ((((auth_role(( SELECT auth.uid() AS uid)) = 'admin'::text) AND (entity_type = ANY (ARRAY['profile'::text, 'profiles'::text, 'user'::text, 'organization'::text, 'organizations'::text, 'permission'::text, 'role_permission'::text, 'role_permissions'::text, 'user_permission_override'::text, 'user_permission_overrides'::text, 'system_config'::text, 'account'::text, 'org_scope_grant'::text, 'user_org_scope_grants'::text]))) OR ((auth_role(( SELECT auth.uid() AS uid)) <> 'admin'::text) AND ((actor_id = ( SELECT auth.uid() AS uid)) OR ((auth_role(( SELECT auth.uid() AS uid)) = 'head'::text) AND org_in_my_subtree(org_id, ( SELECT auth.uid() AS uid)))))));
commit;

-- B. Restore the 14 prior Storage policy expressions. No policy is disabled.
begin;
set local lock_timeout = '1s';
set local search_path = pg_catalog, public;
alter policy budget_receipts_delete on storage.objects using (((bucket_id = 'budget-receipts'::text) AND (owner_id = (auth.uid())::text) AND (NOT (EXISTS ( SELECT 1
   FROM public.petty_cash_receipts receipt
  WHERE (receipt.file_path = objects.name)))) AND (NOT (EXISTS ( SELECT 1
   FROM public.petty_cash_request_attachments attachment
  WHERE (attachment.file_path = objects.name)))) AND (NOT (EXISTS ( SELECT 1
   FROM public.work_cash_assignment_receipts ar
  WHERE ((ar.file_path = objects.name) AND (ar.deleted_at IS NULL)))))));
alter policy budget_receipts_insert on storage.objects with check (((bucket_id = 'budget-receipts'::text) AND public.can_view_department_budget(((storage.foldername(name))[1])::uuid, auth.uid())));
alter policy budget_receipts_read on storage.objects using (((bucket_id = 'budget-receipts'::text) AND public.can_view_department_budget(((storage.foldername(name))[1])::uuid, auth.uid())));
alter policy collaboration_source_insert on storage.objects with check (((bucket_id = 'proposal-drafts'::text) AND public.can_manage_collaboration_draft(public.collaboration_storage_draft_id(name), auth.uid())));
alter policy collaboration_source_read on storage.objects using (((bucket_id = 'proposal-drafts'::text) AND public.is_collaboration_participant(public.collaboration_storage_draft_id(name), auth.uid())));
alter policy collaboration_source_update on storage.objects using (((bucket_id = 'proposal-drafts'::text) AND public.can_manage_collaboration_draft(public.collaboration_storage_draft_id(name), auth.uid())));
alter policy conversation_images_cleanup on storage.objects using (((bucket_id = 'conversation-images'::text) AND public.can_access_conversation_image(name) AND (split_part(name, '/'::text, 2) = (auth.uid())::text) AND (NOT public.chat_avatar_is_used(name)) AND (NOT (EXISTS ( SELECT 1
   FROM public.chat_messages m
  WHERE (m.image_path = objects.name))))));
alter policy conversation_images_upload on storage.objects with check (((bucket_id = 'conversation-images'::text) AND public.can_access_conversation_image(name) AND (split_part(name, '/'::text, 2) = (auth.uid())::text) AND (cardinality(storage.foldername(name)) = 2)));
alter policy eflow_evidence_insert on storage.objects with check (((bucket_id = 'task-attachments'::text) AND (owner_id = (auth.uid())::text) AND eflow_evidence.can_upload(name)));
alter policy eflow_evidence_insert_guard on storage.objects with check (((bucket_id <> ALL (ARRAY['task-attachments'::text, 'task-files'::text])) OR ((bucket_id = 'task-attachments'::text) AND (owner_id = (auth.uid())::text) AND eflow_evidence.can_upload(name))));
alter policy "profile avatar owners can delete" on storage.objects using (((bucket_id = 'profile-avatars'::text) AND ((storage.foldername(name))[1] = (auth.uid())::text)));
alter policy "profile avatar owners can insert" on storage.objects with check (((bucket_id = 'profile-avatars'::text) AND ((storage.foldername(name))[1] = (auth.uid())::text)));
alter policy "profile avatar owners can read" on storage.objects using (((bucket_id = 'profile-avatars'::text) AND ((storage.foldername(name))[1] = (auth.uid())::text)));
alter policy "profile avatar owners can update" on storage.objects using (((bucket_id = 'profile-avatars'::text) AND ((storage.foldername(name))[1] = (auth.uid())::text))) with check (((bucket_id = 'profile-avatars'::text) AND ((storage.foldername(name))[1] = (auth.uid())::text)));
commit;

-- C. Retire only the new read endpoints after client rollback and usage checks.
begin;
set local lock_timeout = '1s';
drop function public.eflow_audit_window();
drop function public.eflow_notification_window(integer);
drop function public.eflow_work_feed(uuid[]);
drop function eflow_r7.feed_summaries(uuid[]);
drop function public.eflow_analytics_funding(uuid[]);
drop function eflow_project.analytics_funding(uuid[]);
commit;

-- D. Optional, only if evidence requires reinstating a duplicate.
-- Run each selected statement outside any transaction, one at a time.
-- CREATE INDEX CONCURRENTLY idx_project_office_members_user_office ON public.project_office_members USING btree (user_id, project_office_id);
-- CREATE INDEX CONCURRENTLY idx_tasks_org_id ON public.tasks USING btree (org_id);
-- CREATE INDEX CONCURRENTLY tasks_assigned_to_idx ON public.tasks USING btree (assigned_to);
-- CREATE INDEX CONCURRENTLY tasks_org_id_idx ON public.tasks USING btree (org_id);
