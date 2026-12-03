-- Avoid telling System Admin accounts to "report it to your Admin" or sending
-- a security_alert notification back to the same Admin who just self-secured
-- their own account.

create or replace function public.eflow_security_notify_admins(
  p_title text,
  p_message text,
  p_actor uuid
)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.notifications (user_id, type, title, message, actor_id, org_id, entity_type)
  select p.id, 'security_alert', p_title, p_message, null, p.org_id, 'account_security'
  from public.profiles p
  where p.is_active
    and p.role in ('admin', 'super_admin')
    and (p_actor is null or p.id <> p_actor);
$$;

create or replace function public.eflow_claim_session_core(
  p_user uuid,
  p_session uuid,
  p_kind text,
  p_label text,
  p_ua text,
  p_ip text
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
  v_role text;
  v_action_hint text;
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

  select full_name, org_id, role into v_name, v_org, v_role from public.profiles where id = p_user;

  insert into public.audit_events (actor_id, actor_name, entity_type, entity_id, action, target_label, change_summary, metadata)
  values (p_user, coalesce(v_name, ''), 'account', p_user::text,
          case when v_kind = 'contested_session' then 'security.contested_session' else 'security.session_displaced' end,
          coalesce(v_name, 'Account'),
          'Signed in on ' || p_label || '; the session on ' || coalesce(reg.device_label, 'another device') || ' was signed out',
          jsonb_build_object('incident_id', v_incident, 'new_device', p_label, 'new_ip', p_ip,
                             'displaced_device', reg.device_label, 'displaced_ip', reg.ip));

  v_action_hint := case
    when v_role in ('admin', 'super_admin')
      then 'If this was not you, sign out all devices and change your password immediately.'
    else 'If this was not you, report it to your Admin.'
  end;

  insert into public.notifications (user_id, type, title, message, org_id, entity_type, reason)
  values (p_user, 'security_new_sign_in', 'New sign-in on your account',
          'Your account was signed in on ' || p_label || ', so your session on ' ||
          coalesce(reg.device_label, 'another device') || ' was signed out. ' || v_action_hint,
          v_org, 'account_security', v_incident::text);

  if v_kind = 'contested_session' then
    perform public.eflow_security_notify_admins(
      'Contested account session',
      coalesce(v_name, 'An account') || ' was signed in from different devices 4+ times in 10 minutes. The password may be shared or compromised.',
      p_user);
  end if;

  return jsonb_build_object('status', 'displaced', 'incident_id', v_incident, 'kind', v_kind);
end $$;

revoke all on function public.eflow_security_notify_admins(text, text, uuid) from public, anon, authenticated;
revoke all on function public.eflow_claim_session_core(uuid, uuid, text, text, text, text) from public, anon, authenticated;

create or replace function public.eflow_claim_session_core(
  p_user uuid,
  p_session uuid,
  p_kind text,
  p_label text,
  p_ua text,
  p_ip text,
  p_device_id text default null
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
  v_role text;
  v_action_hint text;
  v_device_id text := left(nullif(btrim(coalesce(p_device_id, '')), ''), 120);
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
    insert into public.user_session_registry (user_id, session_id, client_kind, device_label, user_agent, ip, device_id)
    values (p_user, p_session, p_kind, p_label, p_ua, p_ip, v_device_id);
    perform public.eflow_expire_other_sessions(p_user, p_session);
    return jsonb_build_object('status', 'registered');
  end if;

  if reg.session_id = p_session then return jsonb_build_object('status', 'current'); end if;

  if reg.session_id is not null then
    select created_at into v_reg_created from auth.sessions
     where id = reg.session_id and (not_after is null or not_after > now());
    if v_reg_created is not null and v_reg_created >= v_new_created then
      return jsonb_build_object('status', 'stale');
    end if;
  end if;

  v_same_device := reg.session_id is not null and (
    (v_device_id is not null and reg.device_id is not null and reg.device_id = v_device_id)
    or (
      v_device_id is null
      and reg.device_id is null
      and reg.client_kind = p_kind
      and md5(coalesce(reg.user_agent, '')) = md5(p_ua)
      and coalesce(reg.ip, '') = p_ip
    )
  );

  update public.user_session_registry
     set session_id = p_session, client_kind = p_kind, device_label = p_label,
         user_agent = p_ua, ip = p_ip, device_id = v_device_id, signed_in_at = now(),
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

  select full_name, org_id, role into v_name, v_org, v_role from public.profiles where id = p_user;

  insert into public.audit_events (actor_id, actor_name, entity_type, entity_id, action, target_label, change_summary, metadata)
  values (p_user, coalesce(v_name, ''), 'account', p_user::text,
          case when v_kind = 'contested_session' then 'security.contested_session' else 'security.session_displaced' end,
          coalesce(v_name, 'Account'),
          'Signed in on ' || p_label || '; the session on ' || coalesce(reg.device_label, 'another device') || ' was signed out',
          jsonb_build_object('incident_id', v_incident, 'new_device', p_label, 'new_ip', p_ip,
                             'displaced_device', reg.device_label, 'displaced_ip', reg.ip));

  v_action_hint := case
    when v_role in ('admin', 'super_admin')
      then 'If this was not you, sign out all devices and change your password immediately.'
    else 'If this was not you, report it to your Admin.'
  end;

  insert into public.notifications (user_id, type, title, message, org_id, entity_type, reason)
  values (p_user, 'security_new_sign_in', 'New sign-in on your account',
          'Your account was signed in on ' || p_label || ', so your session on ' ||
          coalesce(reg.device_label, 'another device') || ' was signed out. ' || v_action_hint,
          v_org, 'account_security', v_incident::text);

  if v_kind = 'contested_session' then
    perform public.eflow_security_notify_admins(
      'Contested account session',
      coalesce(v_name, 'An account') || ' was signed in from different devices 4+ times in 10 minutes. The password may be shared or compromised.',
      p_user);
  end if;

  return jsonb_build_object('status', 'displaced', 'incident_id', v_incident, 'kind', v_kind);
end $$;

revoke all on function public.eflow_claim_session_core(uuid, uuid, text, text, text, text, text) from public, anon, authenticated;
