-- Library desk: reader / borrow / return. Run once in Supabase > SQL Editor.
create table if not exists public.library_visits (
  id           text primary key,
  created_at   timestamptz not null default now(),
  barcode_id   text not null,
  register_no  text,
  student_name text,
  gender       text,
  department   text,
  year         text,
  student_type text,
  activity     text not null check (activity in ('READ','BORROW','RETURN')),
  purpose      text,
  section      text,
  entry_at     timestamptz not null default now(),
  exit_at      timestamptz,
  books_count  integer not null default 0,
  recorded_by  text
);
create index if not exists library_visits_entry_idx on public.library_visits (entry_at desc);
create index if not exists library_visits_barcode_idx on public.library_visits (barcode_id, entry_at desc);

create table if not exists public.library_loans (
  id              uuid primary key default gen_random_uuid(),
  created_at      timestamptz not null default now(),
  visit_id        text,
  return_visit_id text,
  barcode_id      text not null,
  register_no     text,
  student_name    text,
  gender          text,
  department      text,
  year            text,
  student_type    text,
  book_title      text not null,
  accession_no    text,
  borrowed_at     timestamptz not null default now(),
  due_at          timestamptz not null,
  returned_at     timestamptz,
  status          text not null default 'BORROWED' check (status in ('BORROWED','RETURNED')),
  fine_amount     numeric not null default 0,
  remarks         text,
  issued_by       text,
  received_by     text
);
create index if not exists library_loans_status_idx on public.library_loans (status, due_at);
create index if not exists library_loans_barcode_idx on public.library_loans (barcode_id, status);

alter table public.library_visits enable row level security;
alter table public.library_loans enable row level security;

-- New login role: librarian
alter table public.app_users drop constraint if exists app_users_role_check;
alter table public.app_users add constraint app_users_role_check check (role in ('staff','warden','principal','official','librarian','admin'));
notify pgrst, 'reload schema';
