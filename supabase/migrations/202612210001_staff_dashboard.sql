-- Staff dashboard + attendance dashboard. Run once in Supabase > SQL Editor.
create table if not exists public.attendance_marks (
  id               bigint generated always as identity primary key,
  att_date         date not null,                                   -- India date
  period           smallint not null default 1 check (period between 1 and 10),
  barcode_id       text not null,
  register_no      text,
  student_name     text,
  department       text,
  year             text,
  institution      text,
  status           text not null check (status in ('P','A','OD')),  -- Present / Absent / On duty
  marked_by        text,                                            -- login username (or role name)
  marked_by_name   text,
  marked_at        timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (barcode_id, att_date, period)
);
create index if not exists attendance_marks_date_idx on public.attendance_marks (att_date, department, year);
create index if not exists attendance_marks_stu_idx  on public.attendance_marks (barcode_id, att_date desc);
alter table public.attendance_marks enable row level security;   -- locked: only the tec-api function reads / writes

-- faster late-arrival and history queries on the gate log
create index if not exists gate_logs_day_dir_idx on public.gate_logs (scan_day, direction, barcode_id);
notify pgrst, 'reload schema';
