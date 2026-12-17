-- Hostel requests (leave / permission / outing), student portal accounts, notifications and web push.
-- Run once in Supabase > SQL Editor.

create table if not exists public.hostel_requests (
  id              text primary key,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  barcode_id      text not null,
  register_no     text,
  student_name    text,
  gender          text,
  grp             text,                       -- BOYS / GIRLS / OTHER (used to limit each warden to their hostel)
  department      text,
  year            text,
  request_type    text not null check (request_type in ('LEAVE','PERMISSION','OUTING')),
  category        text,
  reason          text,
  destination     text,
  from_at         timestamptz not null,
  to_at           timestamptz not null,
  parent_informed boolean not null default false,
  -- PENDING -> APPROVED -> OUT (scanned out at gate) -> COMPLETED (scanned back in)
  status          text not null default 'PENDING' check (status in ('PENDING','APPROVED','REJECTED','CANCELLED','OUT','COMPLETED')),
  decided_by      text,
  decided_role    text,
  decision_at     timestamptz,
  decision_remarks text,
  actual_out_at   timestamptz,
  actual_in_at    timestamptz
);
create index if not exists hostel_requests_status_idx on public.hostel_requests (status, created_at desc);
create index if not exists hostel_requests_barcode_idx on public.hostel_requests (barcode_id, created_at desc);

-- Student portal logins (password is stored only as a PBKDF2 hash)
create table if not exists public.student_accounts (
  barcode_id     text primary key,
  register_no    text unique,
  password_hash  text not null,
  token_version  integer not null default 1,
  failed_count   integer not null default 0,
  locked_until   timestamptz,
  last_login_at  timestamptz,
  created_at     timestamptz not null default now()
);

-- Notifications. STAFF rows are seen by warden / principal / other authorities (limited by hostel group); STUDENT rows by one student.
create table if not exists public.hostel_notifications (
  id             bigint generated always as identity primary key,
  created_at     timestamptz not null default now(),
  target_type    text not null check (target_type in ('STAFF','STUDENT')),
  target_barcode text,
  grp            text,
  kind           text,
  title          text not null,
  body           text,
  request_id     text
);
create index if not exists hostel_notif_idx on public.hostel_notifications (target_type, created_at desc);
create index if not exists hostel_notif_student_idx on public.hostel_notifications (target_barcode, created_at desc);

-- "Read up to here" marker per viewer (unread count = notifications newer than this)
create table if not exists public.notification_seen (
  viewer_key text primary key,
  seen_at    timestamptz not null default now()
);

-- Browser / phone push subscriptions
create table if not exists public.push_subscriptions (
  id          bigint generated always as identity primary key,
  created_at  timestamptz not null default now(),
  endpoint    text not null unique,
  p256dh      text not null,
  auth        text not null,
  viewer_key  text not null,
  audience    text not null check (audience in ('STAFF','STUDENT')),
  role        text,
  scope       text default 'ALL',
  barcode_id  text
);
create index if not exists push_sub_audience_idx on public.push_subscriptions (audience, barcode_id);

-- User accounts table (created here if you never ran 202612030001_users.sql; safe to run either way)
create table if not exists public.app_users (
  id             uuid primary key default gen_random_uuid(),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  username       text not null unique check (username = lower(username) and username ~ '^[a-z0-9._-]{3,30}$'),
  display_name   text not null,
  role           text not null check (role in ('staff','warden','principal','official','admin')),
  warden_scope   text check (warden_scope in ('ALL','BOYS','GIRLS')),
  password_hash  text not null,
  enabled        boolean not null default true,
  token_version  integer not null default 1,
  failed_count   integer not null default 0,
  locked_until   timestamptz,
  last_login_at  timestamptz,
  created_by     text
);
alter table public.app_users enable row level security;
create table if not exists public.system_audit (audit_id uuid primary key default gen_random_uuid(), timestamp timestamptz default now(), actor_id text, action text, target_id text, details jsonb);
alter table public.system_audit enable row level security;
create index if not exists system_audit_time_idx on public.system_audit (timestamp desc);

-- New login roles: principal and other authorities (HOD / dean / director ...)
alter table public.app_users add column if not exists can_decide boolean not null default false;
alter table public.app_users drop constraint if exists app_users_role_check;
alter table public.app_users add constraint app_users_role_check check (role in ('staff','warden','principal','official','admin'));

alter table public.hostel_requests enable row level security;
alter table public.student_accounts enable row level security;
alter table public.hostel_notifications enable row level security;
alter table public.notification_seen enable row level security;
alter table public.push_subscriptions enable row level security;
-- No policies on purpose: only the Edge Function (service role) can read/write.

notify pgrst, 'reload schema';
