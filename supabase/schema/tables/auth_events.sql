create table if not exists public.auth_events (
  id bigint generated always as identity not null,
  user_id uuid not null,
  event text default 'sign_in'::text not null,
  ip text,
  country text,
  city text,
  user_agent text,
  created_at timestamp with time zone default now() not null,
  constraint auth_events_pkey primary key (id),
  constraint auth_events_user_id_fkey foreign key (user_id) references auth.users(id) on delete cascade
);

create index if not exists auth_events_user_created_idx on public.auth_events using btree (user_id, created_at desc);

alter table public.auth_events enable row level security;

create policy "own insert" on public.auth_events
  as permissive for insert to authenticated
  with check ((auth.uid() = user_id));

create policy "own read" on public.auth_events
  as permissive for select to authenticated
  using ((auth.uid() = user_id));
