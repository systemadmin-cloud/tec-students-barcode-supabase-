-- User accounts (admin creates staff / warden / admin logins with their own password).
-- Run once in Supabase > SQL Editor.

create table if not exists public.app_users (
  id             uuid primary key default gen_random_uuid(),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  username       text not null unique check (username = lower(username) and username ~ '^[a-z0-9._-]{3,30}$'),
  display_name   text not null,
  role           text not null check (role in ('staff','warden','admin')),
  warden_scope   text check (warden_scope in ('ALL','BOYS','GIRLS')),   -- only for role = warden
  password_hash  text not null,          -- PBKDF2 hash, the real password is never stored
  enabled        boolean not null default true,
  token_version  integer not null default 1,   -- bumped on password reset / disable, logs the user out everywhere
  failed_count   integer not null default 0,   -- 5 wrong passwords lock the account for 10 minutes
  locked_until   timestamptz,
  last_login_at  timestamptz,
  created_by     text
);
alter table public.app_users enable row level security;
-- No policies on purpose: only the Edge Function (service role) can read/write.

create index if not exists system_audit_time_idx on public.system_audit (timestamp desc);

-- Refresh PostgREST so the new table is usable immediately (no "schema cache" error).
notify pgrst, 'reload schema';
