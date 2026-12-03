-- Run once in the Supabase SQL editor (paste all at once, then Run)
create table if not exists share_tokens (id bigserial primary key, token uuid not null default gen_random_uuid() unique, label text not null default 'College report', revoked boolean not null default false, created_at timestamptz not null default now());
alter table share_tokens enable row level security;
-- No anon policies: only the service-role key (used in Netlify functions) can read or write this table
