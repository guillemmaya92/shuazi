create table if not exists public.slang (
  id integer not null,
  slang text,
  pinyin text,
  literal text,
  meaning text,
  origin text,
  image text,
  literal_es text,
  meaning_es text,
  origin_es text,
  constraint slang_pkey primary key (id)
);

alter table public.slang enable row level security;

create policy "public read" on public.slang
  as permissive for select to anon, authenticated
  using (true);
