create table if not exists public.chats (
  id bigint generated always as identity not null,
  user_id uuid not null,
  chat_id text not null,
  title text default ''::text not null,
  messages jsonb default '[]'::jsonb not null,
  pinned boolean default false not null,
  created_at timestamp with time zone default now() not null,
  updated_at timestamp with time zone default now() not null,
  constraint chats_pkey primary key (id),
  constraint chats_user_id_fkey foreign key (user_id) references auth.users(id) on delete cascade
);

create unique index if not exists chats_user_chat_uidx on public.chats using btree (user_id, chat_id);
create index if not exists chats_user_updated_idx on public.chats using btree (user_id, updated_at desc);

alter table public.chats enable row level security;

create policy "own delete" on public.chats
  as permissive for delete to authenticated
  using ((auth.uid() = user_id));

create policy "own insert" on public.chats
  as permissive for insert to authenticated
  with check ((auth.uid() = user_id));

create policy "own read" on public.chats
  as permissive for select to authenticated
  using ((auth.uid() = user_id));

create policy "own update" on public.chats
  as permissive for update to authenticated
  using ((auth.uid() = user_id))
  with check ((auth.uid() = user_id));
