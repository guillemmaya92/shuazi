create table if not exists public.char_progress (
  user_id uuid not null,
  char_id integer not null,
  state text default 'left'::text not null,
  updated_at timestamp with time zone default now(),
  due_at timestamp with time zone,
  interval_days integer,
  ease real,
  reps integer,
  last_reviewed timestamp with time zone,
  constraint progress_pkey primary key (user_id, char_id),
  constraint progress_user_id_fkey foreign key (user_id) references public.profiles(id) on delete cascade
);

create index if not exists char_progress_due_idx on public.char_progress using btree (user_id, due_at);

alter table public.char_progress enable row level security;

create policy "own progress" on public.char_progress
  as permissive for all to public
  using ((auth.uid() = user_id));
