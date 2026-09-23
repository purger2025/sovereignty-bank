-- Sovereignty Bank — Supabase schema + RPC helpers
-- Run in SQL Editor:
--   https://supabase.com/dashboard/project/qevqldatbbzbrxlgzdmh/sql
--
-- After running, set SUPABASE_SERVICE_ROLE_KEY in bank-app .env (server only).

-- ─── tables ───────────────────────────────────────────────────────────────

create table if not exists public.bank_users (
  id text primary key,
  username text unique not null,
  full_name text,
  email text,
  phone text,
  salt text,
  password_hash text,
  account_status text default 'pending_id',
  kyc_status text default 'pending_id_upload',
  kyc_verified boolean default false,
  kyc_verified_at timestamptz,
  kyc jsonb default '{}'::jsonb,
  address jsonb default '{}'::jsonb,
  checking numeric(18,2) default 0,
  savings numeric(18,2) default 0,
  ledger jsonb default '[]'::jsonb,
  virtual_account jsonb,
  stripe_customer_id text,
  unit_customer_id text,
  unit_application_id text,
  known_devices jsonb default '[]'::jsonb,
  pre_validated boolean default false,
  pre_validation jsonb,
  is_test_account boolean default false,
  profile jsonb default '{}'::jsonb,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

create index if not exists bank_users_email_idx on public.bank_users (lower(email));
create index if not exists bank_users_username_idx on public.bank_users (lower(username));

create table if not exists public.bank_sessions (
  token text primary key,
  user_id text not null references public.bank_users(id) on delete cascade,
  device_id text,
  created_at timestamptz default now(),
  expires_at timestamptz not null
);

create index if not exists bank_sessions_user_idx on public.bank_sessions (user_id);
create index if not exists bank_sessions_expires_idx on public.bank_sessions (expires_at);

create table if not exists public.bank_otp_challenges (
  challenge_id text primary key,
  user_id text not null references public.bank_users(id) on delete cascade,
  device_id text not null,
  device_label text,
  code_hash text not null,
  attempts int default 0,
  created_at timestamptz default now(),
  expires_at timestamptz not null
);

-- ─── RLS (deny public; service_role bypasses) ─────────────────────────────

alter table public.bank_users enable row level security;
alter table public.bank_sessions enable row level security;
alter table public.bank_otp_challenges enable row level security;

drop policy if exists bank_users_deny_all on public.bank_users;
create policy bank_users_deny_all on public.bank_users
  for all using (false) with check (false);

drop policy if exists bank_sessions_deny_all on public.bank_sessions;
create policy bank_sessions_deny_all on public.bank_sessions
  for all using (false) with check (false);

drop policy if exists bank_otp_deny_all on public.bank_otp_challenges;
create policy bank_otp_deny_all on public.bank_otp_challenges
  for all using (false) with check (false);

-- Expose tables to Data API for service_role (and block anon)
grant usage on schema public to service_role;
grant all on public.bank_users to service_role;
grant all on public.bank_sessions to service_role;
grant all on public.bank_otp_challenges to service_role;

revoke all on public.bank_users from anon, authenticated;
revoke all on public.bank_sessions from anon, authenticated;
revoke all on public.bank_otp_challenges from anon, authenticated;

-- ─── helper: map row → app-shaped json ────────────────────────────────────

create or replace function public.bank_user_to_json(u public.bank_users)
returns jsonb
language sql
stable
as $$
  select jsonb_build_object(
    'id', u.id,
    'username', u.username,
    'fullName', u.full_name,
    'email', u.email,
    'phone', coalesce(u.phone, ''),
    'salt', u.salt,
    'passwordHash', u.password_hash,
    'accountStatus', u.account_status,
    'kycStatus', u.kyc_status,
    'kycVerified', coalesce(u.kyc_verified, false),
    'kycVerifiedAt', u.kyc_verified_at,
    'kyc', coalesce(u.kyc, '{}'::jsonb),
    'address', u.address,
    'checking', coalesce(u.checking, 0),
    'savings', coalesce(u.savings, 0),
    'ledger', coalesce(u.ledger, '[]'::jsonb),
    'virtualAccount', u.virtual_account,
    'stripeCustomerId', u.stripe_customer_id,
    'unitCustomerId', u.unit_customer_id,
    'unitApplicationId', u.unit_application_id,
    'knownDevices', coalesce(u.known_devices, '[]'::jsonb),
    'preValidated', coalesce(u.pre_validated, false),
    'preValidation', u.pre_validation,
    'isTestAccount', coalesce(u.is_test_account, false),
    'createdAt', u.created_at,
    'updatedAt', u.updated_at
  );
$$;

-- ─── upsert full user (called by Express server with service_role) ────────

create or replace function public.bank_upsert_user(payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  uid text := payload->>'id';
  row public.bank_users;
begin
  if uid is null or length(uid) < 3 then
    raise exception 'id required';
  end if;

  insert into public.bank_users as bu (
    id, username, full_name, email, phone, salt, password_hash,
    account_status, kyc_status, kyc_verified, kyc_verified_at, kyc, address,
    checking, savings, ledger, virtual_account,
    stripe_customer_id, unit_customer_id, unit_application_id,
    known_devices, pre_validated, pre_validation, is_test_account,
    created_at, updated_at
  ) values (
    uid,
    lower(payload->>'username'),
    payload->>'fullName',
    lower(payload->>'email'),
    payload->>'phone',
    payload->>'salt',
    payload->>'passwordHash',
    coalesce(payload->>'accountStatus', 'pending_id'),
    coalesce(payload->>'kycStatus', 'pending_id_upload'),
    coalesce((payload->>'kycVerified')::boolean, false),
    nullif(payload->>'kycVerifiedAt', '')::timestamptz,
    coalesce(payload->'kyc', '{}'::jsonb),
    payload->'address',
    coalesce((payload->>'checking')::numeric, 0),
    coalesce((payload->>'savings')::numeric, 0),
    coalesce(payload->'ledger', '[]'::jsonb),
    payload->'virtualAccount',
    payload->>'stripeCustomerId',
    payload->>'unitCustomerId',
    payload->>'unitApplicationId',
    coalesce(payload->'knownDevices', '[]'::jsonb),
    coalesce((payload->>'preValidated')::boolean, false),
    payload->'preValidation',
    coalesce((payload->>'isTestAccount')::boolean, false),
    coalesce(nullif(payload->>'createdAt','')::timestamptz, now()),
    now()
  )
  on conflict (id) do update set
    username = excluded.username,
    full_name = excluded.full_name,
    email = excluded.email,
    phone = excluded.phone,
    salt = coalesce(excluded.salt, bu.salt),
    password_hash = coalesce(excluded.password_hash, bu.password_hash),
    account_status = excluded.account_status,
    kyc_status = excluded.kyc_status,
    kyc_verified = excluded.kyc_verified,
    kyc_verified_at = excluded.kyc_verified_at,
    kyc = excluded.kyc,
    address = excluded.address,
    checking = excluded.checking,
    savings = excluded.savings,
    ledger = excluded.ledger,
    virtual_account = excluded.virtual_account,
    stripe_customer_id = excluded.stripe_customer_id,
    unit_customer_id = excluded.unit_customer_id,
    unit_application_id = excluded.unit_application_id,
    known_devices = excluded.known_devices,
    pre_validated = excluded.pre_validated,
    pre_validation = excluded.pre_validation,
    is_test_account = excluded.is_test_account,
    updated_at = now()
  returning * into row;

  return public.bank_user_to_json(row);
end;
$$;

revoke all on function public.bank_upsert_user(jsonb) from public, anon, authenticated;
grant execute on function public.bank_upsert_user(jsonb) to service_role;

-- ─── lookup by username ───────────────────────────────────────────────────

create or replace function public.bank_get_user_by_username(p_username text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  row public.bank_users;
begin
  select * into row from public.bank_users
  where lower(username) = lower(trim(p_username))
  limit 1;
  if not found then return null; end if;
  return public.bank_user_to_json(row);
end;
$$;

revoke all on function public.bank_get_user_by_username(text) from public, anon, authenticated;
grant execute on function public.bank_get_user_by_username(text) to service_role;

create or replace function public.bank_get_user_by_id(p_id text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  row public.bank_users;
begin
  select * into row from public.bank_users where id = p_id limit 1;
  if not found then return null; end if;
  return public.bank_user_to_json(row);
end;
$$;

revoke all on function public.bank_get_user_by_id(text) from public, anon, authenticated;
grant execute on function public.bank_get_user_by_id(text) to service_role;

create or replace function public.bank_get_user_by_email(p_email text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  row public.bank_users;
begin
  select * into row from public.bank_users
  where lower(email) = lower(trim(p_email))
  limit 1;
  if not found then return null; end if;
  return public.bank_user_to_json(row);
end;
$$;

revoke all on function public.bank_get_user_by_email(text) from public, anon, authenticated;
grant execute on function public.bank_get_user_by_email(text) to service_role;

-- ─── list users (admin) ───────────────────────────────────────────────────

create or replace function public.bank_list_users()
returns jsonb
language sql
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(public.bank_user_to_json(u) order by u.created_at desc), '[]'::jsonb)
  from public.bank_users u;
$$;

revoke all on function public.bank_list_users() from public, anon, authenticated;
grant execute on function public.bank_list_users() to service_role;

-- ─── sessions ─────────────────────────────────────────────────────────────

create or replace function public.bank_create_session(
  p_token text,
  p_user_id text,
  p_device_id text,
  p_expires_at timestamptz
) returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.bank_sessions (token, user_id, device_id, expires_at)
  values (p_token, p_user_id, p_device_id, p_expires_at)
  on conflict (token) do update set
    user_id = excluded.user_id,
    device_id = excluded.device_id,
    expires_at = excluded.expires_at;
end;
$$;

revoke all on function public.bank_create_session(text, text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.bank_create_session(text, text, text, timestamptz) to service_role;

create or replace function public.bank_get_session(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  s public.bank_sessions;
begin
  select * into s from public.bank_sessions where token = p_token limit 1;
  if not found then return null; end if;
  if s.expires_at < now() then
    delete from public.bank_sessions where token = p_token;
    return null;
  end if;
  return jsonb_build_object(
    'token', s.token,
    'userId', s.user_id,
    'deviceId', s.device_id,
    'createdAt', extract(epoch from s.created_at) * 1000,
    'expiresAt', extract(epoch from s.expires_at) * 1000
  );
end;
$$;

revoke all on function public.bank_get_session(text) from public, anon, authenticated;
grant execute on function public.bank_get_session(text) to service_role;

create or replace function public.bank_delete_session(p_token text)
returns void
language sql
security definer
set search_path = public
as $$
  delete from public.bank_sessions where token = p_token;
$$;

revoke all on function public.bank_delete_session(text) from public, anon, authenticated;
grant execute on function public.bank_delete_session(text) to service_role;

notify pgrst, 'reload schema';
