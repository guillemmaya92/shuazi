create table if not exists public.word_progress (
  user_id uuid not null,
  word_id integer not null,
  state text not null,
  updated_at timestamp with time zone default now() not null,
  due_at timestamp with time zone,
  interval_days integer,
  ease real,
  reps integer,
  last_reviewed timestamp with time zone,
  constraint word_progress_pkey primary key (user_id, word_id),
  constraint word_progress_state_check check ((state = any (array['known'::text, 'review'::text]))),
  constraint word_progress_user_id_fkey foreign key (user_id) references auth.users(id) on delete cascade
);

create index if not exists word_progress_due_idx on public.word_progress using btree (user_id, due_at);

alter table public.word_progress enable row level security;

create policy "Users manage own word progress" on public.word_progress
  as permissive for all to public
  using ((auth.uid() = user_id))
  with check ((auth.uid() = user_id));
