create table if not exists public.pos_tags (
  pos character varying(5) not null,
  description character varying(100) not null,
  description_es character varying(100) not null,
  constraint pos_tags_pkey primary key (pos)
);

alter table public.pos_tags enable row level security;

create policy "public read" on public.pos_tags
  as permissive for select to anon, authenticated
  using (true);
