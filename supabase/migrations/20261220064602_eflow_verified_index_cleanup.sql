-- Four small redundant non-unique indexes. For a busy system use separate
-- concurrent drops outside this transaction before replaying this migration.
-- Refuse to queue behind any table user. Never cascade or remove a changed key.
set local lock_timeout = '150ms';
set local statement_timeout = '3s';

do $cleanup$
declare
  candidate record;
  duplicate_oid regclass;
  keeper_oid regclass;
  expected text;
begin
  lock table only public.tasks, only public.project_office_members in access exclusive mode nowait;
  for candidate in select * from (values
    ('idx_tasks_org_id', 'tasks_org_idx', 'public.tasks USING btree (org_id)'),
    ('tasks_org_id_idx', 'tasks_org_idx', 'public.tasks USING btree (org_id)'),
    ('tasks_assigned_to_idx', 'tasks_assignee_idx', 'public.tasks USING btree (assigned_to)'),
    ('idx_project_office_members_user_office', 'project_office_members_user', 'public.project_office_members USING btree (user_id, project_office_id)')
  ) as pairs(duplicate_name, keeper_name, definition)
  loop
    duplicate_oid := to_regclass('public.' || candidate.duplicate_name);
    if duplicate_oid is null then continue; end if;
    keeper_oid := to_regclass('public.' || candidate.keeper_name);
    expected := ' ON ' || candidate.definition;
    if keeper_oid is null or keeper_oid = duplicate_oid
      or pg_get_indexdef(duplicate_oid) is distinct from 'CREATE INDEX ' || candidate.duplicate_name || expected
      or pg_get_indexdef(keeper_oid) is distinct from 'CREATE INDEX ' || candidate.keeper_name || expected
      or (select count(*) from pg_index i where i.indexrelid in (duplicate_oid, keeper_oid)
          and i.indisvalid and i.indisready and i.indislive and not i.indisunique
          and not i.indisprimary and not i.indisreplident and not i.indisclustered
          and not exists (select 1 from pg_constraint c where c.conindid = i.indexrelid)) <> 2
      or pg_relation_size(duplicate_oid) > 65536
    then
      raise exception 'Index pair changed, inspect % and %', candidate.duplicate_name, candidate.keeper_name;
    end if;
    execute format('drop index public.%I restrict', candidate.duplicate_name);
  end loop;
end
$cleanup$;
