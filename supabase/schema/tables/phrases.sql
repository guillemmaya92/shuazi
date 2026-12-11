create table if not exists public.phrases (
  id integer not null,
  phrase text not null,
  pinyin text,
  meaning text,
  meaning_es text,
  count integer,
  constraint phrases_pkey primary key (id)
);

alter table public.phrases enable row level security;

create policy "admin update" on public.phrases
  as permissive for update to authenticated
  using (is_admin())
  with check (is_admin());

create policy "public read" on public.phrases
  as permissive for select to anon, authenticated
  using (true);
