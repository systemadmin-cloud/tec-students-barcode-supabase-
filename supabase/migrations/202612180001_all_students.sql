-- Day scholars and all college students can now apply too. Run once in Supabase > SQL Editor.
alter table public.hostel_requests add column if not exists student_type text not null default 'HOSTEL' check (student_type in ('HOSTEL','DAY_SCHOLAR'));
alter table public.hostel_notifications add column if not exists student_type text not null default 'HOSTEL';
create index if not exists hostel_requests_type_idx on public.hostel_requests (student_type, status, created_at desc);
notify pgrst, 'reload schema';
