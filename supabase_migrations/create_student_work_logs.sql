-- Run once in the Supabase SQL editor to create the student_work_logs table

create table if not exists student_work_logs (
  id            bigserial primary key,
  employee_id   bigint not null references employees(id) on delete cascade,
  work_date     date not null,
  work_description text,
  hard_drive    text,
  created_at    timestamptz not null default now()
);

-- Allow the anon key to read and insert (the app uses the publishable/anon key)
alter table student_work_logs enable row level security;

create policy "Anyone can insert student_work_logs"
  on student_work_logs for insert with check (true);

create policy "Anyone can read student_work_logs"
  on student_work_logs for select using (true);
