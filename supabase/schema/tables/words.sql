create table if not exists public.words (
  id integer not null,
  word text not null,
  pinyin text,
  meaning text,
  meaning_es text,
  hsk integer,
  radical text,
  pos text,
  stroke integer,
  productive integer,
  frequency numeric(18,4),
  antonym text,
  constraint words_pkey primary key (id)
);

alter table public.words enable row level security;

create policy "admin update" on public.words
  as permissive for update to authenticated
  using (is_admin())
  with check (is_admin());

create policy "public read" on public.words
  as permissive for select to anon, authenticated
  using (true);
