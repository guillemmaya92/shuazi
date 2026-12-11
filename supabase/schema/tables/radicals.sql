create table if not exists public.radicals (
  id integer not null,
  radical text not null,
  traditional text,
  pinyin text,
  meaning text,
  meaning_es text,
  stroke integer,
  productive integer,
  frequency numeric(18,2),
  constraint radicals_pkey primary key (id),
  constraint radicals_radical_key unique (radical)
);

alter table public.radicals enable row level security;

create policy "admin update" on public.radicals
  as permissive for update to authenticated
  using (is_admin())
  with check (is_admin());

create policy "public read" on public.radicals
  as permissive for select to anon, authenticated
  using (true);
