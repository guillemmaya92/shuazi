create table if not exists public.user_settings (
  user_id uuid not null,
  game text default 'characters'::text not null,
  hsk_levels integer[] default '{1,2,3,4,5,6}'::integer[] not null,
  statuses text[] default '{left,know,review}'::text[] not null,
  updated_at timestamp with time zone default now() not null,
  theme text default 'light'::text not null,
  lang text,
  constraint user_settings_pkey primary key (user_id),
  constraint user_settings_user_id_fkey foreign key (user_id) references auth.users(id) on delete cascade
);

alter table public.user_settings enable row level security;

create policy "own delete" on public.user_settings
  as permissive for delete to authenticated
  using ((auth.uid() = user_id));

create policy "own insert" on public.user_settings
  as permissive for insert to authenticated
  with check ((auth.uid() = user_id));

create policy "own read" on public.user_settings
  as permissive for select to authenticated
  using ((auth.uid() = user_id));

create policy "own update" on public.user_settings
  as permissive for update to authenticated
  using ((auth.uid() = user_id))
  with check ((auth.uid() = user_id));
