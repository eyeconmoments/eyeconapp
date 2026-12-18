-- Student H&S waiver and contact form
-- Run in Supabase SQL editor

CREATE TABLE IF NOT EXISTS student_waivers (
  id bigint generated always as identity primary key,
  employee_id bigint not null references employees(id) on delete cascade,
  signed_name text not null,
  phone text not null,
  contact_opt_in boolean not null default false,
  signed_at timestamptz not null default now(),
  waiver_text jsonb
);

CREATE UNIQUE INDEX IF NOT EXISTS student_waivers_employee_id_idx ON student_waivers (employee_id);

ALTER TABLE student_waivers ENABLE ROW LEVEL SECURITY;
CREATE POLICY "public_access" ON student_waivers FOR ALL USING (true) WITH CHECK (true);

-- App-wide settings (key-value store)
CREATE TABLE IF NOT EXISTS app_settings (
  id bigint generated always as identity primary key,
  key text not null unique,
  value jsonb not null default '{}'
);

ALTER TABLE app_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY "public_access" ON app_settings FOR ALL USING (true) WITH CHECK (true);
