-- One complete block per profile role. Actual RLS remains in force.
-- This compares both proposed expressions to the live expressions as of the review.
-- It checks visible rows only. Test denied rows separately in staging.

begin read only;
set local statement_timeout = '5s';
set local lock_timeout = '500ms';
do $audit$
declare actor uuid;

begin
  select p.id into strict actor
  from public.profiles p join auth.users u on u.id = p.id
  where p.is_active and p.role = 'admin' and u.email_confirmed_at is not null
  order by p.id limit 1;
  perform set_config('request.jwt.claims',
    json_build_object('sub',actor,'role','authenticated')::text,true);
end $audit$;
set local role authenticated;
select count(*) as visible_rows,
  count(*) filter (where ((auth_role(( SELECT auth.uid() AS uid)) <> 'admin'::text) AND has_permission(( SELECT auth.uid() AS uid), 'audit.read'::text))
    is distinct from ((select public.auth_role(auth.uid())) <> 'admin'::text and (select public.has_permission(auth.uid(),'audit.read'::text)))) as permission_differences,
  count(*) filter (where (((auth_role(( SELECT auth.uid() AS uid)) = 'admin'::text) AND (entity_type = ANY (ARRAY['profile'::text, 'profiles'::text, 'user'::text, 'organization'::text, 'organizations'::text, 'permission'::text, 'role_permission'::text, 'role_permissions'::text, 'user_permission_override'::text, 'user_permission_overrides'::text, 'system_config'::text, 'account'::text, 'org_scope_grant'::text, 'user_org_scope_grants'::text]))) OR ((auth_role(( SELECT auth.uid() AS uid)) <> 'admin'::text) AND ((actor_id = ( SELECT auth.uid() AS uid)) OR ((auth_role(( SELECT auth.uid() AS uid)) = 'head'::text) AND org_in_my_subtree(org_id, ( SELECT auth.uid() AS uid))))))
    is distinct from (
    ((select public.auth_role(auth.uid())) = 'admin'::text and
      entity_type = any(array['profile','profiles','user','organization','organizations',
        'permission','role_permission','role_permissions','user_permission_override',
        'user_permission_overrides','system_config','account','org_scope_grant','user_org_scope_grants']::text[]))
    or
    ((select public.auth_role(auth.uid())) <> 'admin'::text and
      (actor_id = (select auth.uid()) or
        ((select public.auth_role(auth.uid())) = 'head'::text and
         public.org_in_my_subtree(org_id,(select auth.uid())))))
  )) as scope_differences
from public.audit_events;
rollback;

begin read only;
set local statement_timeout = '5s';
set local lock_timeout = '500ms';
do $audit$
declare actor uuid;

begin
  select p.id into strict actor
  from public.profiles p join auth.users u on u.id = p.id
  where p.is_active and p.role = 'head' and u.email_confirmed_at is not null
  order by p.id limit 1;
  perform set_config('request.jwt.claims',
    json_build_object('sub',actor,'role','authenticated')::text,true);
end $audit$;
set local role authenticated;
select count(*) as visible_rows,
  count(*) filter (where ((auth_role(( SELECT auth.uid() AS uid)) <> 'admin'::text) AND has_permission(( SELECT auth.uid() AS uid), 'audit.read'::text))
    is distinct from ((select public.auth_role(auth.uid())) <> 'admin'::text and (select public.has_permission(auth.uid(),'audit.read'::text)))) as permission_differences,
  count(*) filter (where (((auth_role(( SELECT auth.uid() AS uid)) = 'admin'::text) AND (entity_type = ANY (ARRAY['profile'::text, 'profiles'::text, 'user'::text, 'organization'::text, 'organizations'::text, 'permission'::text, 'role_permission'::text, 'role_permissions'::text, 'user_permission_override'::text, 'user_permission_overrides'::text, 'system_config'::text, 'account'::text, 'org_scope_grant'::text, 'user_org_scope_grants'::text]))) OR ((auth_role(( SELECT auth.uid() AS uid)) <> 'admin'::text) AND ((actor_id = ( SELECT auth.uid() AS uid)) OR ((auth_role(( SELECT auth.uid() AS uid)) = 'head'::text) AND org_in_my_subtree(org_id, ( SELECT auth.uid() AS uid))))))
    is distinct from (
    ((select public.auth_role(auth.uid())) = 'admin'::text and
      entity_type = any(array['profile','profiles','user','organization','organizations',
        'permission','role_permission','role_permissions','user_permission_override',
        'user_permission_overrides','system_config','account','org_scope_grant','user_org_scope_grants']::text[]))
    or
    ((select public.auth_role(auth.uid())) <> 'admin'::text and
      (actor_id = (select auth.uid()) or
        ((select public.auth_role(auth.uid())) = 'head'::text and
         public.org_in_my_subtree(org_id,(select auth.uid())))))
  )) as scope_differences
from public.audit_events;
rollback;

begin read only;
set local statement_timeout = '5s';
set local lock_timeout = '500ms';
do $audit$
declare actor uuid;

begin
  select p.id into strict actor
  from public.profiles p join auth.users u on u.id = p.id
  where p.is_active and p.role = 'member' and u.email_confirmed_at is not null
  order by p.id limit 1;
  perform set_config('request.jwt.claims',
    json_build_object('sub',actor,'role','authenticated')::text,true);
end $audit$;
set local role authenticated;
select count(*) as visible_rows,
  count(*) filter (where ((auth_role(( SELECT auth.uid() AS uid)) <> 'admin'::text) AND has_permission(( SELECT auth.uid() AS uid), 'audit.read'::text))
    is distinct from ((select public.auth_role(auth.uid())) <> 'admin'::text and (select public.has_permission(auth.uid(),'audit.read'::text)))) as permission_differences,
  count(*) filter (where (((auth_role(( SELECT auth.uid() AS uid)) = 'admin'::text) AND (entity_type = ANY (ARRAY['profile'::text, 'profiles'::text, 'user'::text, 'organization'::text, 'organizations'::text, 'permission'::text, 'role_permission'::text, 'role_permissions'::text, 'user_permission_override'::text, 'user_permission_overrides'::text, 'system_config'::text, 'account'::text, 'org_scope_grant'::text, 'user_org_scope_grants'::text]))) OR ((auth_role(( SELECT auth.uid() AS uid)) <> 'admin'::text) AND ((actor_id = ( SELECT auth.uid() AS uid)) OR ((auth_role(( SELECT auth.uid() AS uid)) = 'head'::text) AND org_in_my_subtree(org_id, ( SELECT auth.uid() AS uid))))))
    is distinct from (
    ((select public.auth_role(auth.uid())) = 'admin'::text and
      entity_type = any(array['profile','profiles','user','organization','organizations',
        'permission','role_permission','role_permissions','user_permission_override',
        'user_permission_overrides','system_config','account','org_scope_grant','user_org_scope_grants']::text[]))
    or
    ((select public.auth_role(auth.uid())) <> 'admin'::text and
      (actor_id = (select auth.uid()) or
        ((select public.auth_role(auth.uid())) = 'head'::text and
         public.org_in_my_subtree(org_id,(select auth.uid())))))
  )) as scope_differences
from public.audit_events;
rollback;

begin read only;
set local statement_timeout = '5s';
set local lock_timeout = '500ms';
do $audit$
declare actor uuid;

begin
  select p.id into strict actor
  from public.profiles p join auth.users u on u.id = p.id
  where p.is_active and p.role = 'accounting_staff' and u.email_confirmed_at is not null
  order by p.id limit 1;
  perform set_config('request.jwt.claims',
    json_build_object('sub',actor,'role','authenticated')::text,true);
end $audit$;
set local role authenticated;
select count(*) as visible_rows,
  count(*) filter (where ((auth_role(( SELECT auth.uid() AS uid)) <> 'admin'::text) AND has_permission(( SELECT auth.uid() AS uid), 'audit.read'::text))
    is distinct from ((select public.auth_role(auth.uid())) <> 'admin'::text and (select public.has_permission(auth.uid(),'audit.read'::text)))) as permission_differences,
  count(*) filter (where (((auth_role(( SELECT auth.uid() AS uid)) = 'admin'::text) AND (entity_type = ANY (ARRAY['profile'::text, 'profiles'::text, 'user'::text, 'organization'::text, 'organizations'::text, 'permission'::text, 'role_permission'::text, 'role_permissions'::text, 'user_permission_override'::text, 'user_permission_overrides'::text, 'system_config'::text, 'account'::text, 'org_scope_grant'::text, 'user_org_scope_grants'::text]))) OR ((auth_role(( SELECT auth.uid() AS uid)) <> 'admin'::text) AND ((actor_id = ( SELECT auth.uid() AS uid)) OR ((auth_role(( SELECT auth.uid() AS uid)) = 'head'::text) AND org_in_my_subtree(org_id, ( SELECT auth.uid() AS uid))))))
    is distinct from (
    ((select public.auth_role(auth.uid())) = 'admin'::text and
      entity_type = any(array['profile','profiles','user','organization','organizations',
        'permission','role_permission','role_permissions','user_permission_override',
        'user_permission_overrides','system_config','account','org_scope_grant','user_org_scope_grants']::text[]))
    or
    ((select public.auth_role(auth.uid())) <> 'admin'::text and
      (actor_id = (select auth.uid()) or
        ((select public.auth_role(auth.uid())) = 'head'::text and
         public.org_in_my_subtree(org_id,(select auth.uid())))))
  )) as scope_differences
from public.audit_events;
rollback;
