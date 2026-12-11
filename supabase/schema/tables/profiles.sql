create table if not exists public.profiles (
  id uuid not null,
  email text,
  created_at timestamp with time zone default now(),
  plan text default 'pro'::text,
  full_name text,
  avatar_url text,
  country text,
  locale text,
  languages text,
  timezone text,
  platform text,
  last_login timestamp with time zone,
  is_admin boolean default false not null,
  constraint profiles_pkey primary key (id),
  constraint profiles_id_fkey foreign key (id) references auth.users(id) on delete cascade
);

alter table public.profiles enable row level security;

create policy "own profile" on public.profiles
  as permissive for all to public
  using ((auth.uid() = id));

create policy "own profile insert" on public.profiles
  as permissive for insert to authenticated
  with check ((auth.uid() = id));

create policy "own profile read" on public.profiles
  as permissive for select to authenticated
  using ((auth.uid() = id));

create policy "own profile update" on public.profiles
  as permissive for update to authenticated
  using ((auth.uid() = id))
  with check ((auth.uid() = id));

-- Triggers on this table: see ../triggers/protect_is_admin.sql
