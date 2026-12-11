create table if not exists public.text_progress (
  user_id uuid not null,
  text_id integer not null,
  state text default 'read'::text not null,
  updated_at timestamp with time zone default now() not null,
  constraint text_progress_pkey primary key (user_id, text_id),
  constraint text_progress_state_check check ((state = any (array['read'::text, 'review'::text]))),
  constraint text_progress_text_id_fkey foreign key (text_id) references public.texts(id) on delete cascade,
  constraint text_progress_user_id_fkey foreign key (user_id) references auth.users(id) on delete cascade
);

alter table public.text_progress enable row level security;

create policy "own delete" on public.text_progress
  as permissive for delete to authenticated
  using ((auth.uid() = user_id));

create policy "own insert" on public.text_progress
  as permissive for insert to authenticated
  with check ((auth.uid() = user_id));

create policy "own read" on public.text_progress
  as permissive for select to authenticated
  using ((auth.uid() = user_id));

create policy "own update" on public.text_progress
  as permissive for update to authenticated
  using ((auth.uid() = user_id))
  with check ((auth.uid() = user_id));
