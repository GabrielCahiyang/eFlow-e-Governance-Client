# Dynamic RBAC & Visual Approval Flow Engine — Live Architecture Reference

## Ground-Truth Schema Summary (Verified via Supabase MCP `ixnfphgjyelhckjwjkdv`)
- **Existing RBAC Preserved (Zero Breaking Changes to EflowWeb / EflowMobile):**
  - `public.profiles` (`role IN ('admin','head','accounting_staff','member')`, `custom_role_key`)
  - `public.custom_roles` (`key`, `label`, `description`, `base_role`)
  - `public.role_permissions`, `public.user_permission_overrides`, `public.has_permission(...)`
- **Additive Dynamic Hierarchy & DAG Workflow Engine Deployed:**
  - `public.role_hierarchy` — Single-parent reporting tree unifying built-in & custom roles (`admin_set_role_parent` enforces cycle protection; `trg_guard_custom_role_in_active_workflow` blocks deleting any role used by a published flow or pending token).
  - Design-time: `workflow_blueprints`, `workflow_versions` (partial unique published index), `workflow_nodes`, `workflow_edges`.
  - Runtime: `workflow_instances` (version-pinned), `workflow_active_tokens`, `workflow_action_logs` (append-only).
  - Transactional RPCs: `wf_validate_version`, `wf_create_blueprint`, `wf_clone_to_draft`, `wf_publish_version`, `wf_start_instance`, `wf_advance_token` (`SELECT ... FOR UPDATE`, maker-checker separation `actor <> requester`, zero Admin operational bypass), `wf_resubmit_instance`, `wf_list_my_pending_approvals`.
- **Seeded `v1` Live Blueprints:**
  1. `cash_advance_approval` (Cash Advance & Liquidation — `₱50,000` threshold branch)
  2. `task_review_flow` (Task Output Review)
  3. `project_closeout_seal` (Project Closeout & Seal)
  4. `office_petty_cash_flow` (Office Petty Cash)

## Simplified Office-Worker UI (`src/app/features/workflows/`)
- Mounted under Admin **Roles & Access** (`Role Hierarchy` & `Approval Flows` tabs) and Inbox **Needs action** (`WorkflowPendingApprovalsPanel` + `WorkflowActionBar` + `WorkflowProgressTracker`).
- Strictly uses `--eflow-*` design tokens (`src/styles/foundation-tokens.css`), `@xyflow/react`, `@dagrejs/dagre`, `BoundedTextInput`/`BoundedTextarea`, `MoneyInput`, `formatPeso`, and `formatManilaDateTime`.
