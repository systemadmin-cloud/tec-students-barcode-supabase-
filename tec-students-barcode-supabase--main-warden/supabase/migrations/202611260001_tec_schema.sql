create extension if not exists pgcrypto;
create table if not exists students (barcode_id text primary key, register_no text unique, student_name text not null, gender text, department text, student_mobile text, parent_mobile text, year text, hostel_status text, institution text, card_status text default 'ACTIVE', source_sheets text);
create table if not exists gate_logs (id uuid primary key default gen_random_uuid(), timestamp timestamptz default now(), barcode_id text, register_no text, student_name text, gender text, department text, year text, hostel_status text, institution text, direction text, gate text, scanned_by text, activity text default 'Gate Entry', reason text, remarks text, books_taken int default 0, books_returned int default 0, method text default 'SCAN', activity_type text);
create table if not exists outing_requests (request_id text primary key, created_at timestamptz default now(), barcode_id text, register_no text, student_name text, department text, reason text, destination text, requested_departure timestamptz, expected_return timestamptz, status text default 'PENDING', approved_by text, decision_at timestamptz, actual_departure timestamptz, actual_return timestamptz, remarks text, request_type text default 'OUT');
create table if not exists staff_permissions (staff_id text primary key, name text, email text, role text, allowed_gates text, enabled boolean default true, updated_at timestamptz default now());
create table if not exists system_audit (audit_id uuid primary key default gen_random_uuid(), timestamp timestamptz default now(), actor_id text, action text, target_id text, details jsonb);
create table if not exists system_settings (key text primary key, value jsonb);
create index if not exists gate_logs_timestamp_idx on gate_logs(timestamp); create index if not exists gate_logs_barcode_idx on gate_logs(barcode_id);
-- Backend accesses tables with service-role credentials. RLS blocks direct anon table access.
DO $$ declare t text; begin foreach t in array array['students','gate_logs','outing_requests','staff_permissions','system_audit','system_settings'] loop execute format('alter table %I enable row level security',t); end loop; end $$;


-- Upgrade additions: durable Google Sheets mirror queue and operational safeguards.
alter table gate_logs add column if not exists sheets_synced boolean not null default false;
alter table gate_logs add column if not exists sheets_sync_error text;
alter table gate_logs add column if not exists sync_attempts integer not null default 0;
alter table gate_logs add column if not exists device_id text;
alter table gate_logs add column if not exists scan_day date generated always as ((timestamp at time zone 'Asia/Kolkata')::date) stored;
create index if not exists gate_logs_day_barcode_idx on gate_logs(scan_day, barcode_id, timestamp desc);
create index if not exists outing_status_created_idx on outing_requests(status, created_at desc);
create index if not exists students_name_idx on students(student_name);
create table if not exists sheets_sync_queue (
  id bigint generated always as identity primary key,
  entity_type text not null,
  entity_id text not null,
  action text not null,
  payload jsonb not null,
  status text not null default 'PENDING' check(status in ('PENDING','DONE','FAILED')),
  attempts integer not null default 0,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(entity_type, entity_id, action)
);
create index if not exists sheets_sync_queue_pending_idx on sheets_sync_queue(status, created_at) where status <> 'DONE';
alter table sheets_sync_queue enable row level security;
