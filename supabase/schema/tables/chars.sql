create table if not exists public.chars (
  id integer not null,
  "char" text not null,
  pinyin text,
  meaning text,
  meaning_es text,
  radical text,
  pos text,
  hsk integer,
  stroke integer,
  productive integer,
  frequency numeric(18,4),
  constraint chars_pkey primary key (id),
  constraint chars_radical_fkey foreign key (radical) references public.radicals(radical)
);

alter table public.chars enable row level security;

create policy "admin update" on public.chars
  as permissive for update to authenticated
  using (is_admin())
  with check (is_admin());

create policy "public read" on public.chars
  as permissive for select to anon, authenticated
  using (true);
