-- Only uncached auth.uid() changes. Leave roles, modes, guard policies and row predicates intact.
set local lock_timeout = '2s';
set local search_path = pg_catalog;
alter policy budget_receipts_delete on storage.objects using (((bucket_id = 'budget-receipts'::text) AND (owner_id = ((select auth.uid()))::text) AND (NOT (EXISTS ( SELECT 1
   FROM public.petty_cash_receipts receipt
  WHERE (receipt.file_path = objects.name)))) AND (NOT (EXISTS ( SELECT 1
   FROM public.petty_cash_request_attachments attachment
  WHERE (attachment.file_path = objects.name)))) AND (NOT (EXISTS ( SELECT 1
   FROM public.work_cash_assignment_receipts ar
  WHERE ((ar.file_path = objects.name) AND (ar.deleted_at IS NULL)))))));

alter policy budget_receipts_insert on storage.objects with check (((bucket_id = 'budget-receipts'::text) AND public.can_view_department_budget(((storage.foldername(name))[1])::uuid, (select auth.uid()))));

alter policy budget_receipts_read on storage.objects using (((bucket_id = 'budget-receipts'::text) AND public.can_view_department_budget(((storage.foldername(name))[1])::uuid, (select auth.uid()))));

alter policy collaboration_source_insert on storage.objects with check (((bucket_id = 'proposal-drafts'::text) AND public.can_manage_collaboration_draft(public.collaboration_storage_draft_id(name), (select auth.uid()))));

alter policy collaboration_source_read on storage.objects using (((bucket_id = 'proposal-drafts'::text) AND public.is_collaboration_participant(public.collaboration_storage_draft_id(name), (select auth.uid()))));

alter policy collaboration_source_update on storage.objects using (((bucket_id = 'proposal-drafts'::text) AND public.can_manage_collaboration_draft(public.collaboration_storage_draft_id(name), (select auth.uid()))));

alter policy conversation_images_cleanup on storage.objects using (((bucket_id = 'conversation-images'::text) AND public.can_access_conversation_image(name) AND (split_part(name, '/'::text, 2) = ((select auth.uid()))::text) AND (NOT public.chat_avatar_is_used(name)) AND (NOT (EXISTS ( SELECT 1
   FROM public.chat_messages m
  WHERE (m.image_path = objects.name))))));

alter policy conversation_images_upload on storage.objects with check (((bucket_id = 'conversation-images'::text) AND public.can_access_conversation_image(name) AND (split_part(name, '/'::text, 2) = ((select auth.uid()))::text) AND (cardinality(storage.foldername(name)) = 2)));

alter policy eflow_evidence_insert on storage.objects with check (((bucket_id = 'task-attachments'::text) AND (owner_id = ((select auth.uid()))::text) AND eflow_evidence.can_upload(name)));

alter policy eflow_evidence_insert_guard on storage.objects with check (((bucket_id <> ALL (ARRAY['task-attachments'::text, 'task-files'::text])) OR ((bucket_id = 'task-attachments'::text) AND (owner_id = ((select auth.uid()))::text) AND eflow_evidence.can_upload(name))));

alter policy "profile avatar owners can delete" on storage.objects using (((bucket_id = 'profile-avatars'::text) AND ((storage.foldername(name))[1] = ((select auth.uid()))::text)));

alter policy "profile avatar owners can insert" on storage.objects with check (((bucket_id = 'profile-avatars'::text) AND ((storage.foldername(name))[1] = ((select auth.uid()))::text)));

alter policy "profile avatar owners can read" on storage.objects using (((bucket_id = 'profile-avatars'::text) AND ((storage.foldername(name))[1] = ((select auth.uid()))::text)));

alter policy "profile avatar owners can update" on storage.objects using (((bucket_id = 'profile-avatars'::text) AND ((storage.foldername(name))[1] = ((select auth.uid()))::text))) with check (((bucket_id = 'profile-avatars'::text) AND ((storage.foldername(name))[1] = ((select auth.uid()))::text)));
