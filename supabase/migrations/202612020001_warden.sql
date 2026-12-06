-- Warden dashboard: remarks / "not permitted" rules and blocked-attempt log.
-- Run once in Supabase > SQL Editor.

create table if not exists public.warden_remarks (
  id          uuid primary key default gen_random_uuid(),
  created_at  timestamptz not null default now(),
  barcode_id  text not null,
  register_no text,
  student_name text,
  gender      text,
  -- NOTE = just a remark; BLOCK_* = scanner refuses that movement
  restriction text not null default 'NOTE' check (restriction in ('NOTE','BLOCK_OUT','BLOCK_IN','BLOCK_BOTH')),
  remark      text not null,
  valid_until date,                       -- optional: rule stops after this date (IST). NULL = until lifted
  active      boolean not null default true,
  created_by  text,
  lifted_by   text,
  lifted_at   timestamptz
);
create index if not exists warden_remarks_barcode_active_idx on public.warden_remarks (barcode_id) where active;
create index if not exists warden_remarks_created_idx on public.warden_remarks (created_at desc);

create table if not exists public.warden_blocked_attempts (
  id          uuid primary key default gen_random_uuid(),
  timestamp   timestamptz not null default now(),
  scan_day    date generated always as ((timestamp at time zone 'Asia/Kolkata')::date) stored,
  barcode_id  text not null,
  register_no text,
  student_name text,
  gender      text,
  department  text,
  year        text,
  direction   text,
  gate        text,
  restriction text,
  remark      text,
  remark_id   uuid,
  scanned_by  text
);
create index if not exists warden_blocked_day_idx on public.warden_blocked_attempts (scan_day, timestamp desc);

alter table public.warden_remarks enable row level security;
alter table public.warden_blocked_attempts enable row level security;
-- No policies on purpose: only the Edge Function (service role) can read/write.

-- Refresh PostgREST so the new tables are usable immediately.
notify pgrst, 'reload schema';
