# Reviewed SQL proposals

These are optional changes for a tested release. Nothing here was applied. Run the read-only scripts in this directory first. Save the current definitions and grants again at release time. If the catalog has changed, reconcile the differences first.

## 1. Return the admin window and exact total with one visibility scan

The SELECT below was tested under the authenticated role and compared with the existing two-scan pattern. Use it inside an approved **security invoker** read RPC with an empty search path and explicit execute grants to the intended role. Only the SELECT was tested. A new API endpoint still needs review. Preserve the UI's exact coverage check and full record mapping. SQL result column names here are output aliases.

```sql
with page as (
  select a as item, count(*) over () as total
  from public.audit_events a
  order by a.created_at desc, a.id desc
  limit 500
)
select coalesce(max(total),0) as total, coalesce(json_agg(item order by (item).created_at desc, (item).id desc),'[]'::json) as events
from page;
```

This still processes all visible matches to obtain an exact total. At larger volume, page a narrow projection, load JSON details only on demand and request the exact total separately when needed. If a consistent page and count are required, keep the single-snapshot query. Revert by routing the client back to the original request before removing the optional RPC.

## 2. Hoist only the actor-dependent portion of audit RLS

First review sections 22 and 25 of [diagnostics.sql](diagnostics.sql). Both public helpers are STABLE, both inputs in the permission check are statement constants, and the role checks do not depend on the audit row. Each scalar subquery may have its own InitPlan. The two permissive policies stay separate so the OR and the independent restrictive project check retain their scope. Run [policy-checks.sql](policy-checks.sql) first. Never wrap the entire subtree, entity visibility, ownership or task check as a constant.

**Staging rehearsal** uses short lock waits and rolls back. ALTER POLICY needs a table lock. Test in an isolated branch before considering a separately reviewed deployment. Use a controlled transaction with a commit only for that approved deployment.

```sql
begin;
set local lock_timeout = '500ms';
set local statement_timeout = '5s';
alter policy audit_read_permission on public.audit_events
  using ((select public.auth_role(auth.uid())) <> 'admin'::text and (select public.has_permission(auth.uid(),'audit.read'::text)));
alter policy audit_read_scoped on public.audit_events
  using (
    ((select public.auth_role(auth.uid())) = 'admin'::text and
      entity_type = any(array['profile','profiles','user','organization','organizations',
        'permission','role_permission','role_permissions','user_permission_override',
        'user_permission_overrides','system_config','account','org_scope_grant','user_org_scope_grants']::text[]))
    or
    ((select public.auth_role(auth.uid())) <> 'admin'::text and
      (actor_id = (select auth.uid()) or
        ((select public.auth_role(auth.uid())) = 'head'::text and
         public.org_in_my_subtree(org_id,(select auth.uid())))))
  );
rollback;
```

**Restore** the original expressions below only if this exact change was released with unchanged originals. The restrictive `private_project_audit_visibility` policy remains in force throughout. This does not modify any write policy.

```sql
begin;
set local lock_timeout = '500ms';
set local search_path = pg_catalog, public;
alter policy audit_read_permission on public.audit_events
  using ((auth_role(( SELECT auth.uid() AS uid)) <> 'admin'::text) AND has_permission(( SELECT auth.uid() AS uid), 'audit.read'::text));
alter policy audit_read_scoped on public.audit_events
  using (((auth_role(( SELECT auth.uid() AS uid)) = 'admin'::text) AND (entity_type = ANY (ARRAY['profile'::text, 'profiles'::text, 'user'::text, 'organization'::text, 'organizations'::text, 'permission'::text, 'role_permission'::text, 'role_permissions'::text, 'user_permission_override'::text, 'user_permission_overrides'::text, 'system_config'::text, 'account'::text, 'org_scope_grant'::text, 'user_org_scope_grants'::text]))) OR ((auth_role(( SELECT auth.uid() AS uid)) <> 'admin'::text) AND ((actor_id = ( SELECT auth.uid() AS uid)) OR ((auth_role(( SELECT auth.uid() AS uid)) = 'head'::text) AND org_in_my_subtree(org_id, ( SELECT auth.uid() AS uid))))));
commit;
```

The costly row-specific helper delegates to `eflow_publication.audit_visible`. It checks unpublished projects and related tasks and searches prior discarded-project events. Profile it separately in staging. Preserve current and future hiding rules for every entity type. Do not inline a recursive query on the same RLS-protected table into the policy or bypass RLS for the new client query.

## 3. Storage auth call rewrites

The following **read-only generator** creates review text for the 14 identified policies, with a restore statement alongside each. It only changes literal auth.uid() occurrences in the specified expressions. It assumes the catalog still matches the evidence. Inspect the output for nested wrapping, changed policies, schema qualification and changed helper signatures. Do not run generated text automatically. Preserve implicit WITH CHECK inheritance when it is currently omitted. Only use a supported owner/Storage policy workflow.

```sql
begin read only;
set local search_path = pg_catalog;
with originals as (
  select policyname, format('alter policy %I on %I.%I%s%s;',policyname,schemaname,tablename,
    case when qual is null then '' else ' using ('||qual||')' end,
    case when with_check is null then '' else ' with check ('||with_check||')' end
  ) as restore_sql
  from pg_policies
  where schemaname='storage' and tablename='objects'
    and policyname in (
      'budget_receipts_delete',
      'budget_receipts_insert',
      'budget_receipts_read',
      'collaboration_source_insert',
      'collaboration_source_read',
      'collaboration_source_update',
      'conversation_images_cleanup',
      'conversation_images_upload',
      'eflow_evidence_insert',
      'eflow_evidence_insert_guard',
      'profile avatar owners can delete',
      'profile avatar owners can insert',
      'profile avatar owners can read',
      'profile avatar owners can update'
    )
)
select policyname, replace(restore_sql,'auth.uid()','(select auth.uid())') as proposal, restore_sql
from originals
where restore_sql like '%auth.uid()%' and restore_sql not ilike '%select auth.uid()%'
order by 1;
rollback;
```

Use the same controlled search path while applying the reviewed expressions. Run in a short transaction with a lock timeout, one logical bucket at a time. Verify a valid and an invalid folder, owner, object, draft and linked receipt for SELECT, INSERT, UPDATE and DELETE as applicable, including the separate evidence guard. Revert reviewed changes using the saved restore output. Never disable the restrictive guards.

## 4. Concurrent index work

Run each CREATE or DROP as **one standalone statement outside a transaction**, off peak. Check the same keys, predicates and ordering in sections 16–19 first. Use a dedicated session with a short lock timeout, one build per table, and monitor `pg_stat_progress_create_index`. Concurrent operations can still wait, use CPU and I/O and leave an invalid index after failure. Inspect validity before retry. [PostgreSQL concurrent index guidance](https://www.postgresql.org/docs/17/sql-createindex.html#SQL-CREATEINDEX-CONCURRENTLY)

### Duplicate cleanup, low return

Section 18 must still show all seven as valid, nonunique, outside constraints, replica identity and clustering. Retain `tasks_org_idx`, `tasks_assignee_idx` and `project_office_members_user`. Search for explicit name dependencies in deployment scripts. The four removals save only 64 KiB at audit size. Postpone if any check fails.

```sql
drop index concurrently public.idx_tasks_org_id;
drop index concurrently public.tasks_org_id_idx;
drop index concurrently public.tasks_assigned_to_idx;
drop index concurrently public.idx_project_office_members_user_office;
```

Restore only removed indexes, using the recorded definitions with CONCURRENTLY added.

```sql
CREATE INDEX CONCURRENTLY idx_tasks_org_id ON public.tasks USING btree (org_id);
CREATE INDEX CONCURRENTLY tasks_org_id_idx ON public.tasks USING btree (org_id);
CREATE INDEX CONCURRENTLY tasks_assigned_to_idx ON public.tasks USING btree (assigned_to);
CREATE INDEX CONCURRENTLY idx_project_office_members_user_office ON public.project_office_members USING btree (user_id, project_office_id);
```

### Conditional additions only

The following index names are proposals. No current plan requires a new index. Test one candidate at a time against a realistic data copy. Do not install the whole list.

| Candidate | Evidence required before keeping it |
|---|---|
| Active task order | A bounded page uses the same order as taskRealtimeService and sorts or scans many more rows than it returns. The current page returns all 26 active rows. A full exact count still has to check visibility. |
| Audit entities | Multi-ID lookups in reports read too many blocks after narrowing columns and fixing RLS. The current single-ID probe already used audit_entity_idx. Check ID-only access separately from entity_type + entity_id. |
| Subtask updates | The DISTINCT ON in public.r7_work_tree shows a growing sort per root. The sampled direct probe returned zero updates. Keep the existing task_id index until usage validates any replacement. |
| Assignment FK | Parent changes or line lookups demonstrably scan work_cash_assignments. The current active indexes lead with other keys or expressions. Select other FK candidates only from [the constraint review](evidence/foreign-keys.csv). |

```sql
create index concurrently eflow_tasks_live_created_id
  on public.tasks (created_at desc, id asc) where deleted_at is null;
create index concurrently eflow_audit_entity_id_id
  on public.audit_events (entity_id, id);
create index concurrently eflow_subtask_updates_latest
  on public.subtask_progress_updates (task_id, subtask_id, created_at desc, id desc);
create index concurrently eflow_cash_assignments_allocation_line
  on public.work_cash_assignments (allocation_line_id);
```

Rollback only newly created candidates after verifying ownership and definitions. Do not drop a pre-existing object with a matching name.

```sql
drop index concurrently public.eflow_tasks_live_created_id;
drop index concurrently public.eflow_audit_entity_id_id;
drop index concurrently public.eflow_subtask_updates_latest;
drop index concurrently public.eflow_cash_assignments_allocation_line;
```

No index here eliminates the recursive capability calculations or the second exact-count scan. Avoid modifying managed schemas or indexing every JSONB column.
