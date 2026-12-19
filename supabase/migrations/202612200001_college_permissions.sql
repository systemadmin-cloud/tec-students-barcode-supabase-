-- College permission (class incharge -> HOD -> principal) + hostel permission, department staff positions.
-- Run once in Supabase > SQL Editor.
alter table public.hostel_requests add column if not exists permission_scope text not null default 'HOSTEL' check (permission_scope in ('HOSTEL','COLLEGE'));
alter table public.hostel_requests add column if not exists stage text;                       -- who must decide next while PENDING: WARDEN / CLASS_INCHARGE / HOD / PRINCIPAL
alter table public.hostel_requests add column if not exists approvals jsonb not null default '[]'::jsonb;  -- trail of who approved / forwarded
-- Earlier day scholar requests were college requests; send pending ones to the principal
update public.hostel_requests set permission_scope = 'COLLEGE' where student_type = 'DAY_SCHOLAR';
update public.hostel_requests set stage = case when permission_scope = 'COLLEGE' then 'PRINCIPAL' else 'WARDEN' end where status = 'PENDING' and stage is null;
create index if not exists hostel_requests_scope_idx on public.hostel_requests (permission_scope, stage, status);

-- HOD / class incharge positions (role "official" with a position, department and year)
alter table public.app_users add column if not exists staff_position text check (staff_position in ('HOD','CLASS_INCHARGE','OTHER'));
alter table public.app_users add column if not exists dept text;
alter table public.app_users add column if not exists year text;

-- Notifications addressed to one staff member (their HOD / class incharge)
alter table public.hostel_notifications add column if not exists target_user text;
alter table public.hostel_notifications add column if not exists scope_kind text not null default 'HOSTEL';
update public.hostel_notifications set scope_kind = 'COLLEGE' where target_type = 'STAFF' and student_type = 'DAY_SCHOLAR';
create index if not exists hostel_notif_user_idx on public.hostel_notifications (target_user, created_at desc);
alter table public.push_subscriptions add column if not exists user_id text;
alter table public.push_subscriptions add column if not exists positioned boolean not null default false;
create index if not exists push_sub_user_idx on public.push_subscriptions (user_id);
notify pgrst, 'reload schema';
