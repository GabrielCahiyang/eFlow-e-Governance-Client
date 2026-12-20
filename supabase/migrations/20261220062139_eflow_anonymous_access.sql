-- Existing public-site login discovery and the two Storage policy entry points
-- retain their current ACLs. Authenticated and service_role have explicit grants.
set local lock_timeout = '2s';
set local statement_timeout = '20s';

alter policy profiles_read_all on public.profiles to authenticated;
revoke all privileges on public.profiles from anon, public;

-- Scope the calling policies before withdrawing anonymous helper execution.
alter policy channels_member_read on public.chat_channels to authenticated;
alter policy messages_member_insert on public.chat_messages to authenticated;
alter policy messages_member_read on public.chat_messages to authenticated;
alter policy notes_privileged on public.employee_notes to authenticated;
alter policy work_cash_assignment_receipts_read on public.work_cash_assignment_receipts to authenticated;
alter policy work_cash_assignments_read on public.work_cash_assignments to authenticated;

-- Exact audited signatures, including overloaded routines. Never sweep future RPCs.
-- Skip absent signatures for clean installations with a different migration history.
do $acl$
declare
  signature text;
  routine regprocedure;
begin
  foreach signature in array array[
    'public.acknowledge_petty_cash_release(uuid)',
    'public.adjust_department_fiscal_budget(uuid,numeric,text,text)',
    'public.admin_evaluate_retention_due()',
    'public.admin_get_retention_disposition_detail(uuid)',
    'public.admin_get_retention_overview()',
    'public.admin_preview_project_purge(uuid,text)',
    'public.admin_seal_snapshots_overview(integer)',
    'public.admin_set_project_legal_hold(uuid,boolean,text)',
    'public.admin_set_role_parent(text,text,text)',
    'public.assign_accounting_document_number()',
    'public.assign_task(uuid,uuid,text)',
    'public.assign_work_cash(uuid,uuid,text,uuid,numeric,text,uuid,uuid)',
    'public.assign_work_cash(uuid,uuid,text,uuid,numeric,text,uuid)',
    'public.audit_access_control_change()',
    'public.audit_and_propagate_skill_tag_changes()',
    'public.audit_cash_release_change()',
    'public.audit_liquidation_change()',
    'public.audit_receipt_attachment()',
    'public.audit_work_status_definition_changes()',
    'public.auth_org_path(uuid)',
    'public.auth_role(uuid)',
    'public.can_access_org(uuid,uuid,text)',
    'public.can_act_on_workflow_token(uuid,uuid)',
    'public.can_contribute_task(uuid,uuid)',
    'public.can_create_scoped_work(uuid,uuid)',
    'public.can_log_assignment_receipt(uuid,uuid)',
    'public.can_manage_department_accounting(uuid,uuid)',
    'public.can_manage_project(uuid,uuid)',
    'public.can_manage_subtasks(uuid,uuid)',
    'public.can_manage_task(uuid,uuid)',
    'public.can_see_project(uuid,uuid)',
    'public.can_see_task(uuid,uuid)',
    'public.close_department_fiscal_budget(uuid,text)',
    'public.commit_single_department_proposal_budget()',
    'public.create_default_department_accounting_settings()',
    'public.create_default_user_preferences()',
    'public.create_petty_cash_request(uuid,numeric,text,date,uuid)',
    'public.create_petty_cash_request(uuid,numeric,text,date)',
    'public.create_project_with_details(jsonb)',
    'public.create_subtask_budget_allocation(uuid,uuid,uuid,numeric,text)',
    'public.create_task_with_details(jsonb)',
    'public.create_work_budget_allocation(uuid,uuid,numeric,text)',
    'public.decide_assignment_receipt_review(uuid,boolean,text,uuid)',
    'public.decide_petty_cash_leader_review(uuid,boolean,text)',
    'public.decide_petty_cash_liquidation_leader_review(uuid,boolean,text)',
    'public.decide_petty_cash_liquidation(uuid,boolean,text)',
    'public.decide_petty_cash_request(uuid,boolean,text)',
    'public.decide_work_budget_allocation(uuid,boolean,text)',
    'public.delete_assignment_receipt(uuid)',
    'public.delete_subtask_budget_allocation(uuid)',
    'public.expire_process_mining_snapshots()',
    'public.get_pending_assignment_receipt_reviews(uuid)',
    'public.get_project_financial_closeout_summary(uuid)',
    'public.get_request_assignment_receipts(uuid)',
    'public.guard_admin_permission_overrides()',
    'public.guard_collaboration_task_staffing()',
    'public.guard_custom_role_in_active_workflow()',
    'public.guard_financial_work_completion()',
    'public.guard_last_active_admin()',
    'public.guard_liquidation_release_acknowledgement()',
    'public.guard_petty_cash_allocation_capacity()',
    'public.guard_subtask_contributor_update()',
    'public.guard_subtask_due_date_bounds()',
    'public.guard_subtask_due_date_update()',
    'public.guard_task_financial_completion()',
    'public.guard_work_budget_allocation_caps()',
    'public.is_admin(uuid)',
    'public.is_channel_member(uuid,uuid)',
    'public.is_department_accounting_staff(uuid,uuid)',
    'public.is_department_budget_approver(uuid,uuid)',
    'public.is_department_budget_head(uuid,uuid)',
    'public.is_office_output_reviewer(uuid,uuid)',
    'public.is_project_member(uuid,uuid)',
    'public.is_super_admin(uuid)',
    'public.lock_department_fiscal_budget(uuid)',
    'public.normalize_cash_request_reservation_window()',
    'public.notify_assignment_receipt_accounting_review()',
    'public.notify_corrected_cash_request_reviewer()',
    'public.notify_department_accounting_settlement()',
    'public.org_in_my_subtree(uuid,uuid)',
    'public.post_cash_release_general_journal()',
    'public.prevent_accounting_record_mutation()',
    'public.prevent_budget_ledger_mutation()',
    'public.prevent_self_privilege_escalation()',
    'public.r3_create_personal_project(uuid,uuid,text)',
    'public.r3_create_workspace(uuid,text,text)',
    'public.r3_list_workspaces()',
    'public.r3_personal_member_candidates(uuid)',
    'public.r3_personal_project_command(uuid,text,jsonb,uuid)',
    'public.r3_personal_project_snapshot(uuid)',
    'public.r3_select_workspace(uuid)',
    'public.recall_work_cash(uuid,text,uuid)',
    'public.record_assignment_receipt(uuid,text,text,date,text,numeric,jsonb,text,text,text,bigint,uuid)',
    'public.record_initial_task_lifecycle()',
    'public.resubmit_petty_cash_request(uuid,numeric,text,date)',
    'public.retention_admin_save_policy(jsonb)',
    'public.rls_auto_enable()',
    'public.save_department_fiscal_budget_v2(uuid,integer,numeric,numeric,integer,boolean,numeric,text,jsonb)',
    'public.save_department_fiscal_budget(uuid,integer,numeric,numeric,numeric,text,jsonb)',
    'public.save_login_branding_settings(text,text)',
    'public.settle_accounting_liquidation_with_return(uuid,boolean,text,text)',
    'public.submit_petty_cash_liquidation(uuid,numeric,text,jsonb)',
    'public.submit_subtask_cash_clearance(uuid,uuid,text,uuid)',
    'public.sync_custom_role_hierarchy()',
    'public.sync_petty_cash_request_organizations()',
    'public.transition_task_status(uuid,text,text,text)',
    'public.user_effective_role_key(uuid)',
    'public.wf_advance_token(uuid,text,text)',
    'public.wf_archive_blueprint(uuid)',
    'public.wf_check_publish_lock()',
    'public.wf_clone_to_draft(uuid)',
    'public.wf_create_blueprint(text,text,text)',
    'public.wf_current_entity_assignees(text,text)',
    'public.wf_current_entity_token(text,text,uuid)',
    'public.wf_enter_node_internal(uuid,uuid,integer)',
    'public.wf_execute_domain_transition(uuid,text,uuid,text)',
    'public.wf_has_active_instance(text,text)',
    'public.wf_list_my_pending_approvals()',
    'public.wf_publish_version(uuid,boolean)',
    'public.wf_rename_blueprint(uuid,text,text)',
    'public.wf_resolve_instance_node_assignees(uuid,uuid)',
    'public.wf_resolve_node_assignees(uuid,uuid,uuid)',
    'public.wf_resolve_published_first_assignees(text,text,text,uuid,uuid,uuid,jsonb)',
    'public.wf_restore_archived_version(uuid)',
    'public.wf_restore_default_flow(uuid)',
    'public.wf_resubmit_instance(uuid,jsonb,text)',
    'public.wf_role_label(text)',
    'public.wf_start_instance(text,text,text,text,uuid,uuid,jsonb)',
    'public.wf_sync_entity_instance_start(text,text,text,text,uuid,uuid,uuid,jsonb)',
    'public.wf_trg_cash_advance_start()',
    'public.wf_trg_office_petty_cash_decision_sync()',
    'public.wf_trg_office_petty_cash_start()',
    'public.wf_trg_project_opening_start()',
    'public.wf_user_can_view_instance(uuid,uuid)',
    'public.wf_validate_version(uuid)',
    'public.wf_version_has_instances(uuid)'
  ] loop
    routine := to_regprocedure(signature);
    if routine is null then continue; end if;
    if exists (select from pg_proc where oid=routine and prosecdef and has_function_privilege('anon',oid,'execute')) then
      execute format('revoke execute on function %s from public, anon', routine);
      if not has_function_privilege('authenticated',routine,'execute')
        or not has_function_privilege('service_role',routine,'execute') then
        raise exception 'Required signed-in grants missing for %', signature;
      end if;
    end if;
  end loop;
  if has_table_privilege('anon','public.profiles','select')
    or not has_table_privilege('authenticated','public.profiles','select')
    or not has_function_privilege('anon','public.eflow_login_gateway_endpoint()','execute') then
    raise exception 'Unexpected directory or sign-in permissions';
  end if;
end
$acl$;
