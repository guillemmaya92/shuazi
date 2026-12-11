create table if not exists public.components (
  id integer not null,
  component text not null,
  pinyin text,
  meaning text,
  meaning_es text,
  stroke integer,
  productive integer,
  frequency numeric(18,2),
  constraint components_pkey primary key (id)
);

alter table public.components enable row level security;

create policy "admin update" on public.components
  as permissive for update to authenticated
  using (is_admin())
  with check (is_admin());

create policy "public read" on public.components
  as permissive for select to anon, authenticated
  using (true);
