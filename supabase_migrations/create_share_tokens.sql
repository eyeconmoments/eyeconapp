-- Run once in the Supabase SQL editor

create table if not exists share_tokens (
  id         bigserial primary key,
  token      uuid not null default gen_random_uuid() unique,
  label      text not null default 'College report',
  revoked    boolean not null default false,
  created_at timestamptz not null default now()
);

alter table share_tokens enable row level security;

-- Only the admin app (anon key) can insert and read its own tokens
create policy "Anon can insert share_tokens"
  on share_tokens for insert with check (true);

create policy "Anon can read share_tokens"
  on share_tokens for select using (true);

create policy "Anon can update share_tokens"
  on share_tokens for update using (true);
