-- The deletion handler verifies the JWT through Auth before checking this session.
-- Only its server-side client may read session validity; app roles cannot call it.
create or replace function public.account_deletion_session_is_active(
  p_user_id uuid, p_session_id uuid
) returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from auth.sessions s
    where s.id = p_session_id and s.user_id = p_user_id
      and (s.not_after is null or s.not_after > now())
  );
$$;
revoke all on function public.account_deletion_session_is_active(uuid, uuid) from public, anon, authenticated;
grant execute on function public.account_deletion_session_is_active(uuid, uuid) to service_role;

-- Keep the original covering sender index and remove its exact duplicate.
drop index if exists public.connection_requests_sender_recent_idx;
create index if not exists profile_view_grants_profile_idx on private.profile_view_grants(profile_id);
create index if not exists conversation_activity_user_idx on public.conversation_activity(user_id);
create index if not exists profile_reports_reported_user_idx on public.profile_reports(reported_user);
create index if not exists profile_reports_reviewed_by_idx on public.profile_reports(reviewed_by);

-- Avoid conflicts between RETURNS TABLE profile_id variables and index columns.
CREATE OR REPLACE FUNCTION public.my_inbox()
 RETURNS TABLE(id uuid, profile_id uuid, display_name text, photo_path text, status text, first_message text, last_message text, updated_at timestamp with time zone, unread_count integer, profile_preview jsonb)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_user_id uuid := auth.uid();
begin
  if v_user_id is null then raise exception 'Authentication required'; end if;
  insert into private.profile_view_grants(viewer_id, profile_id, expires_at)
  select v_user_id, p.id, now() + interval '10 minutes'
  from public.connection_requests r
  join public.profiles p on p.id = case when r.sender_id = v_user_id then r.recipient_id else r.sender_id end
  where (r.sender_id = v_user_id or r.recipient_id = v_user_id)
    and (r.status = 'accepted' or (r.status = 'pending' and r.recipient_id = v_user_id))
    and p.account_status = 'active'
    and not private.users_are_blocked(v_user_id, p.id)
  on conflict on constraint profile_view_grants_pkey do update set expires_at = excluded.expires_at;

  return query
  select r.id,
    p.id,
    p.display_name,
    p.photo_path,
    case when r.status = 'accepted' then 'chat' else 'request' end,
    r.initial_message,
    coalesce(latest.body, r.initial_message, ''),
    coalesce(latest.created_at, r.responded_at, r.created_at),
    case when r.status = 'pending' then 1 else (
      select count(*)::integer from public.messages unread
      where unread.request_id = r.id and unread.sender_id <> v_user_id
        and unread.created_at > coalesce(
          case when r.sender_id = v_user_id then r.sender_read_at else r.recipient_read_at end,
          r.created_at
        )
    ) end,
    jsonb_build_object('bio', p.bio, 'genderLabel', case when p.show_gender then
      case when p.gender = 'Self-describe' then nullif(p.gender_description, '')
        when p.gender = 'Prefer not to say' then null else p.gender end else null end)
  from public.connection_requests r
  join public.profiles p on p.id = case when r.sender_id = v_user_id then r.recipient_id else r.sender_id end
  left join lateral (
    select m.body, m.created_at from public.messages m
      where m.request_id = r.id order by m.created_at desc limit 1
  ) latest on true
  where (r.status = 'accepted' or (r.status = 'pending' and r.recipient_id = v_user_id))
    and (r.sender_id = v_user_id or r.recipient_id = v_user_id)
    and p.account_status = 'active'
    and not private.users_are_blocked(v_user_id, p.id)
  order by coalesce(latest.created_at, r.responded_at, r.created_at) desc;
end;
$function$;
CREATE OR REPLACE FUNCTION public.resolve_profile_qr(p_token uuid)
 RETURNS TABLE(profile_id uuid, display_name text, age smallint, photo_path text, bio text, gender_label text, social_links jsonb, distance_range text, interests text[])
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare v_user_id uuid := auth.uid(); v_profile_id uuid;
begin
  if v_user_id is null then raise exception 'Authentication required'; end if;
  select p.id into v_profile_id from public.profiles p
    where p.qr_token = p_token and p.account_status = 'active' and p.id <> v_user_id;
  if v_profile_id is null or private.users_are_blocked(v_user_id, v_profile_id) then
    return;
  end if;
  insert into private.profile_view_grants(viewer_id, profile_id, expires_at)
    values (v_user_id, v_profile_id, now() + interval '10 minutes')
    on conflict on constraint profile_view_grants_pkey do update set expires_at = excluded.expires_at;
  return query
  select p.id, p.display_name, p.age, p.photo_path, p.bio,
    case when p.show_gender then
      case when p.gender = 'Self-describe' then nullif(p.gender_description, '')
        when p.gender = 'Prefer not to say' then null else p.gender end
      else null end,
    coalesce((select jsonb_agg(jsonb_build_object('platform', link.platform, 'value', link.handle, 'visible', true)
      order by link.platform) from public.profile_links link where link.user_id = p.id and link.visible), '[]'::jsonb),
    'Found by QR', '{}'::text[]
  from public.profiles p where p.id = v_profile_id;
end;
$function$;
