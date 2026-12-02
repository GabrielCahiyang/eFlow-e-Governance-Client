-- Single active session per account + "Not you? Report to Admin".
-- New sign-in displaces older sessions, the displaced client is told why via realtime,
-- and the user can report an unrecognized sign-in (Admin is alerted + audited).

-- â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ Tables â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
create table if not exists public.user_session_registry (
  user_id uuid primary key references auth.users(id) on delete cascade,
  session_id uuid,
  client_kind text not null default 'web' check (client_kind in ('web', 'mobile')),
  device_label text,
  user_agent text,
  ip text,
  signed_in_at timestamptz not null default now(),
  revoked_by_admin_at timestamptz,
  revoke_reason text check (revoke_reason in ('reported', 'admin') or revoke_reason is null)
);

create table if not exists public.account_security_incidents (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  kind text not null check (kind in ('session_displaced', 'contested_session', 'admin_force_signout')),
  displaced_session_id uuid,
  displaced_device text,
  new_device text,
  new_ip text,
  new_user_agent text,
  report_token text,
  report_token_expires_at timestamptz,
  status text not null default 'open' check (status in ('open', 'confirmed_by_user', 'reported', 'acknowledged')),
  reported_at timestamptz,
  reported_note text check (reported_note is null or length(reported_note) <= 300),
  acknowledged_by uuid references public.profiles(id) on delete set null,
  acknowledged_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists account_security_incidents_user_created_idx
  on public.account_security_incidents (user_id, created_at desc);
create index if not exists account_security_incidents_status_idx
  on public.account_security_incidents (status, created_at desc) where status = 'reported';

alter table public.user_session_registry enable row level security;
alter table public.account_security_incidents enable row level security;

revoke all on public.user_session_registry from anon, authenticated;
revoke all on public.account_security_incidents from anon, authenticated;
grant select on public.user_session_registry to authenticated;
-- report_token is intentionally NOT granted: only SECURITY DEFINER RPCs can read it.
grant select (id, user_id, kind, displaced_session_id, displaced_device, new_device, new_ip,
              new_user_agent, status, reported_at, reported_note, acknowledged_by,
              acknowledged_at, created_at)
  on public.account_security_incidents to authenticated;

create policy session_registry_select_own on public.user_session_registry
  for select to authenticated using (user_id = (select auth.uid()));

create policy security_incidents_select_own on public.account_security_incidents
  for select to authenticated using (user_id = (select auth.uid()));

create policy security_incidents_select_admin on public.account_security_incidents
  for select to authenticated using (
    exists (select 1 from public.profiles p
            where p.id = (select auth.uid()) and p.is_active and p.role in ('admin', 'super_admin'))
  );

alter publication supabase_realtime add table public.user_session_registry;

-- Block clients from forging security notifications (server RPCs bypass RLS as owner).
create policy notifs_block_security_client_insert on public.notifications
  as restrictive for insert to authenticated
  with check (type not like 'security\_%');

insert into public.system_config (key, value)
values ('single_session_enforcement', 'true')
on conflict (key) do nothing;

-- â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ Internal helpers â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
create or replace function public.eflow_security_notify_admins(p_title text, p_message text, p_actor uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.notifications (user_id, type, title, message, actor_id, org_id, entity_type)
  select p.id, 'security_alert', p_title, p_message, null, p.org_id, 'account_security'
  from public.profiles p
  where p.is_active and p.role in ('admin', 'super_admin');
$$;

create or replace function public.eflow_expire_other_sessions(p_user uuid, p_keep uuid)
returns void
language sql
security definer
set search_path = ''
as $
  update auth.sessions set not_after = now()
   where user_id = p_user and (p_keep is null or id <> p_keep)
     and (not_after is null or not_after > now());
$;
create or replace function public.eflow_claim_session_core(
  p_user uuid, p_session uuid, p_kind text, p_label text, p_ua text, p_ip text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_enabled boolean;
  reg public.user_session_registry;
  v_new_created timestamptz;
  v_reg_created timestamptz;
  v_same_device boolean;
  v_recent integer;
  v_kind text;
  v_token text;
  v_incident uuid;
  v_name text;
  v_org uuid;
begin
  if p_user is null or p_session is null then return jsonb_build_object('status', 'invalid'); end if;
  if p_kind not in ('web', 'mobile') then p_kind := 'web'; end if;
  p_label := left(coalesce(nullif(btrim(p_label), ''), initcap(p_kind)), 120);
  p_ua := left(coalesce(p_ua, ''), 400);
  p_ip := left(coalesce(split_part(p_ip, ',', 1), ''), 64);

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('eflow-session-' || p_user::text, 0));

  select coalesce((select value from public.system_config where key = 'single_session_enforcement'), 'true') = 'true'
    into v_enabled;
  if not v_enabled then return jsonb_build_object('status', 'disabled'); end if;

  select created_at into v_new_created from auth.sessions
   where id = p_session and user_id = p_user and (not_after is null or not_after > now());
  if v_new_created is null then return jsonb_build_object('status', 'no_session'); end if;

  select * into reg from public.user_session_registry where user_id = p_user;
  if not found then
    insert into public.user_session_registry (user_id, session_id, client_kind, device_label, user_agent, ip)
    values (p_user, p_session, p_kind, p_label, p_ua, p_ip);
    perform public.eflow_expire_other_sessions(p_user, p_session);
    return jsonb_build_object('status', 'registered');
  end if;

  if reg.session_id = p_session then return jsonb_build_object('status', 'current'); end if;

  if reg.session_id is not null then
    select created_at into v_reg_created from auth.sessions
     where id = reg.session_id and (not_after is null or not_after > now());
    -- An older (kicked) session must never steal the registration back.
    if v_reg_created is not null and v_reg_created >= v_new_created then
      return jsonb_build_object('status', 'stale');
    end if;
  end if;

  v_same_device := reg.session_id is not null
    and reg.client_kind = p_kind
    and md5(coalesce(reg.user_agent, '')) = md5(p_ua);

  update public.user_session_registry
     set session_id = p_session, client_kind = p_kind, device_label = p_label,
         user_agent = p_ua, ip = p_ip, signed_in_at = now(),
         revoked_by_admin_at = null, revoke_reason = null
   where user_id = p_user;

  perform public.eflow_expire_other_sessions(p_user, p_session);

  if reg.session_id is null or v_same_device then
    return jsonb_build_object('status', case when v_same_device then 'replaced_silent' else 'registered' end);
  end if;

  select count(*) into v_recent from public.account_security_incidents
   where user_id = p_user and kind in ('session_displaced', 'contested_session')
     and created_at > now() - interval '10 minutes';
  v_kind := case when v_recent >= 3 then 'contested_session' else 'session_displaced' end;
  v_token := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');

  insert into public.account_security_incidents (
    user_id, kind, displaced_session_id, displaced_device, new_device, new_ip, new_user_agent,
    report_token, report_token_expires_at)
  values (p_user, v_kind, reg.session_id, reg.device_label, p_label, p_ip, p_ua,
          v_token, now() + interval '7 days')
  returning id into v_incident;

  select full_name, org_id into v_name, v_org from public.profiles where id = p_user;

  insert into public.audit_events (actor_id, actor_name, entity_type, entity_id, action, target_label, change_summary, metadata)
  values (p_user, coalesce(v_name, ''), 'account', p_user::text,
          case when v_kind = 'contested_session' then 'security.contested_session' else 'security.session_displaced' end,
          coalesce(v_name, 'Account'),
          'Signed in on ' || p_label || '; the session on ' || coalesce(reg.device_label, 'another device') || ' was signed out',
          jsonb_build_object('incident_id', v_incident, 'new_device', p_label, 'new_ip', p_ip,
                             'displaced_device', reg.device_label, 'displaced_ip', reg.ip));

  insert into public.notifications (user_id, type, title, message, org_id, entity_type, reason)
  values (p_user, 'security_new_sign_in', 'New sign-in on your account',
          'Your account was signed in on ' || p_label || ', so your session on ' ||
          coalesce(reg.device_label, 'another device') || ' was signed out. If this was not you, report it to your Admin.',
          v_org, 'account_security', v_incident::text);

  if v_kind = 'contested_session' then
    perform public.eflow_security_notify_admins(
      'Contested account session',
      coalesce(v_name, 'An account') || ' was signed in from different devices 4+ times in 10 minutes. The password may be shared or compromised.',
      p_user);
  end if;

  return jsonb_build_object('status', 'displaced', 'incident_id', v_incident, 'kind', v_kind);
end $$;

create or replace function public.eflow_report_incident_core(p_incident uuid, p_note text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  inc public.account_security_incidents;
  v_name text;
begin
  select * into inc from public.account_security_incidents where id = p_incident for update;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  if inc.status = 'reported' then return jsonb_build_object('status', 'already_reported'); end if;
  p_note := left(btrim(coalesce(p_note, '')), 300);

  update public.account_security_incidents
     set status = 'reported', reported_at = now(), reported_note = nullif(p_note, ''), report_token = null
   where id = inc.id;

  update public.user_session_registry
     set session_id = null, revoked_by_admin_at = now(), revoke_reason = 'reported'
   where user_id = inc.user_id;
  perform public.eflow_expire_other_sessions(inc.user_id, null);

  select full_name into v_name from public.profiles where id = inc.user_id;

  insert into public.audit_events (actor_id, actor_name, entity_type, entity_id, action, target_label, change_summary, metadata)
  values (inc.user_id, coalesce(v_name, ''), 'account', inc.user_id::text,
          'security.unrecognized_signin_reported', coalesce(v_name, 'Account'),
          'Reported an unrecognized sign-in from ' || coalesce(inc.new_device, 'unknown device') || '; all sessions were signed out',
          jsonb_build_object('incident_id', inc.id, 'new_device', inc.new_device, 'new_ip', inc.new_ip,
                             'note', nullif(p_note, '')));

  perform public.eflow_security_notify_admins(
    'Unrecognized sign-in reported',
    coalesce(v_name, 'A user') || ' reported a sign-in they did not make (' ||
      coalesce(inc.new_device, 'unknown device') || '). All of their sessions were signed out.',
    inc.user_id);

  return jsonb_build_object('status', 'reported');
end $$;

-- â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ Public RPCs â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
create or replace function public.eflow_claim_session(p_client_kind text default 'web', p_device_label text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_sid uuid;
  h json;
begin
  if v_uid is null then raise exception 'Not signed in' using errcode = '42501'; end if;
  begin v_sid := (auth.jwt() ->> 'session_id')::uuid; exception when others then v_sid := null; end;
  begin h := nullif(current_setting('request.headers', true), '')::json; exception when others then h := null; end;
  return public.eflow_claim_session_core(v_uid, v_sid, p_client_kind, p_device_label,
    h ->> 'user-agent', coalesce(h ->> 'x-forwarded-for', h ->> 'cf-connecting-ip'));
end $$;

create or replace function public.eflow_claim_session_service(
  p_user uuid, p_session uuid, p_client_kind text, p_device_label text, p_user_agent text, p_ip text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.role() is distinct from 'service_role' then raise exception 'service role only' using errcode = '42501'; end if;
  return public.eflow_claim_session_core(p_user, p_session, p_client_kind, p_device_label, p_user_agent, p_ip);
end $$;

create or replace function public.eflow_session_is_current()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_sid uuid;
  reg public.user_session_registry;
  v_enabled boolean;
begin
  if v_uid is null then return jsonb_build_object('current', false); end if;
  begin v_sid := (auth.jwt() ->> 'session_id')::uuid; exception when others then v_sid := null; end;
  select coalesce((select value from public.system_config where key = 'single_session_enforcement'), 'true') = 'true' into v_enabled;
  if not v_enabled then return jsonb_build_object('current', true, 'enforced', false); end if;
  select * into reg from public.user_session_registry where user_id = v_uid;
  if not found then return jsonb_build_object('current', true, 'enforced', true, 'registered', false); end if;
  return jsonb_build_object('current', reg.session_id is not distinct from v_sid, 'enforced', true, 'registered', true);
end $$;

create or replace function public.eflow_get_my_displacement()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_sid uuid;
  inc public.account_security_incidents;
  reg public.user_session_registry;
begin
  if v_uid is null then return null; end if;
  begin v_sid := (auth.jwt() ->> 'session_id')::uuid; exception when others then v_sid := null; end;

  select * into reg from public.user_session_registry where user_id = v_uid;
  if found and reg.session_id is null and reg.revoke_reason is not null then
    return jsonb_build_object('reason', case reg.revoke_reason when 'reported' then 'reported_unrecognized' else 'admin_force_signout' end,
                              'occurred_at', reg.revoked_by_admin_at);
  end if;

  select * into inc from public.account_security_incidents
   where user_id = v_uid and displaced_session_id = v_sid
   order by created_at desc limit 1;
  if not found then return null; end if;

  return jsonb_build_object(
    'reason', 'signed_in_elsewhere',
    'incident_id', inc.id,
    'status', inc.status,
    'new_device', inc.new_device,
    'displaced_device', inc.displaced_device,
    'occurred_at', inc.created_at,
    'report_token', case when inc.status in ('open', 'confirmed_by_user')
                          and inc.report_token_expires_at > now() then inc.report_token end);
end $$;

create or replace function public.eflow_confirm_my_incident(p_incident uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.account_security_incidents set status = 'confirmed_by_user'
   where id = p_incident and user_id = auth.uid() and status = 'open';
end $$;

create or replace function public.eflow_report_my_incident(p_incident uuid, p_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null or not exists (
    select 1 from public.account_security_incidents where id = p_incident and user_id = auth.uid()
  ) then raise exception 'Incident not found' using errcode = '42501'; end if;
  return public.eflow_report_incident_core(p_incident, p_note);
end $$;

create or replace function public.eflow_report_incident_with_token(p_incident uuid, p_token text, p_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.role() is distinct from 'service_role' then raise exception 'service role only' using errcode = '42501'; end if;
  if not exists (
    select 1 from public.account_security_incidents
     where id = p_incident and report_token is not null and report_token = p_token
       and report_token_expires_at > now() and status in ('open', 'confirmed_by_user')
  ) then return jsonb_build_object('status', 'invalid'); end if;
  return public.eflow_report_incident_core(p_incident, p_note);
end $$;

create or replace function public.eflow_admin_list_security_incidents(p_limit integer default 100)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from public.profiles where id = auth.uid() and is_active and role in ('admin', 'super_admin')) then
    raise exception 'Admin only' using errcode = '42501';
  end if;
  return coalesce((
    select jsonb_agg(row_to_json(t) order by t.created_at desc) from (
      select i.id, i.user_id, p.full_name, p.email, i.kind, i.status, i.new_device, i.new_ip,
             i.displaced_device, i.reported_note, i.reported_at, i.created_at, i.acknowledged_at
        from public.account_security_incidents i
        join public.profiles p on p.id = i.user_id
       where i.status in ('reported', 'acknowledged') or i.kind = 'contested_session'
       order by i.created_at desc
       limit greatest(1, least(coalesce(p_limit, 100), 200))
    ) t), '[]'::jsonb);
end $$;

create or replace function public.eflow_admin_ack_incident(p_incident uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare v_actor uuid := auth.uid(); v_name text; inc public.account_security_incidents;
begin
  if not exists (select 1 from public.profiles where id = v_actor and is_active and role in ('admin', 'super_admin')) then
    raise exception 'Admin only' using errcode = '42501';
  end if;
  update public.account_security_incidents
     set status = 'acknowledged', acknowledged_by = v_actor, acknowledged_at = now()
   where id = p_incident and status in ('reported', 'open', 'confirmed_by_user')
   returning * into inc;
  if inc.id is null then return; end if;
  select full_name into v_name from public.profiles where id = v_actor;
  insert into public.audit_events (actor_id, actor_name, entity_type, entity_id, action, target_label, change_summary, metadata)
  values (v_actor, coalesce(v_name, 'Admin'), 'account', inc.user_id::text, 'security.incident_acknowledged',
          'Security incident', 'Admin acknowledged a security incident', jsonb_build_object('incident_id', inc.id));
end $$;

create or replace function public.eflow_admin_force_signout(p_user uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare v_actor uuid := auth.uid(); v_name text; v_target text;
begin
  if not exists (select 1 from public.profiles where id = v_actor and is_active and role in ('admin', 'super_admin')) then
    raise exception 'Admin only' using errcode = '42501';
  end if;
  insert into public.user_session_registry (user_id, session_id, revoked_by_admin_at, revoke_reason)
  values (p_user, null, now(), 'admin')
  on conflict (user_id) do update set session_id = null, revoked_by_admin_at = now(), revoke_reason = 'admin';
  perform public.eflow_expire_other_sessions(p_user, null);
  select full_name into v_name from public.profiles where id = v_actor;
  select full_name into v_target from public.profiles where id = p_user;
  insert into public.audit_events (actor_id, actor_name, entity_type, entity_id, action, target_label, change_summary, metadata)
  values (v_actor, coalesce(v_name, 'Admin'), 'account', p_user::text, 'security.admin_force_signout',
          coalesce(v_target, 'Account'), 'Admin signed this account out of all devices', '{}'::jsonb);
end $$;

create or replace function public.save_single_session_enforcement(p_enabled boolean)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare v_actor uuid := auth.uid(); v_name text; v_before text;
begin
  if v_actor is null or not public.has_permission(v_actor, 'settings.manage') then
    raise exception 'The settings.manage capability is required' using errcode = '42501';
  end if;
  select value into v_before from public.system_config where key = 'single_session_enforcement';
  insert into public.system_config (key, value, updated_at)
  values ('single_session_enforcement', case when p_enabled then 'true' else 'false' end, now())
  on conflict (key) do update set value = excluded.value, updated_at = excluded.updated_at;
  select full_name into v_name from public.profiles where id = v_actor;
  insert into public.audit_events (actor_id, actor_name, entity_type, action, target_label, change_summary, before_data, after_data)
  values (v_actor, coalesce(v_name, 'Admin'), 'system_config', 'settings.single_session.updated', 'One active session per account',
          case when p_enabled then 'Turned ON one active session per account' else 'Turned OFF one active session per account' end,
          jsonb_build_object('single_session_enforcement', coalesce(v_before, 'true')),
          jsonb_build_object('single_session_enforcement', case when p_enabled then 'true' else 'false' end));
  return p_enabled;
end $$;

-- â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ Privileges â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
revoke all on function public.eflow_security_notify_admins(text, text, uuid) from public, anon, authenticated;
revoke all on function public.eflow_expire_other_sessions(uuid, uuid) from public, anon, authenticated;
revoke all on function public.eflow_claim_session_core(uuid, uuid, text, text, text, text) from public, anon, authenticated;
revoke all on function public.eflow_report_incident_core(uuid, text) from public, anon, authenticated;
revoke all on function public.eflow_claim_session_service(uuid, uuid, text, text, text, text) from public, anon, authenticated;
revoke all on function public.eflow_report_incident_with_token(uuid, text, text) from public, anon, authenticated;
grant execute on function public.eflow_claim_session_service(uuid, uuid, text, text, text, text) to service_role;
grant execute on function public.eflow_report_incident_with_token(uuid, text, text) to service_role;

do $$
declare f text;
begin
  foreach f in array array[
    'eflow_claim_session(text, text)', 'eflow_session_is_current()', 'eflow_get_my_displacement()',
    'eflow_confirm_my_incident(uuid)', 'eflow_report_my_incident(uuid, text)',
    'eflow_admin_list_security_incidents(integer)', 'eflow_admin_ack_incident(uuid)',
    'eflow_admin_force_signout(uuid)', 'save_single_session_enforcement(boolean)'
  ] loop
    execute format('revoke all on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated, service_role', f);
  end loop;
end $$;
