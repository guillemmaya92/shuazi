create table if not exists public.texts (
  id integer generated always as identity not null,
  title text not null,
  title_en text,
  title_es text,
  hsk smallint not null,
  "position" numeric(6,3) default 0 not null,
  source text,
  audio_url text,
  published boolean default true not null,
  created_at timestamp with time zone default now() not null,
  content jsonb not null,
  constraint texts_pkey primary key (id),
  constraint texts_hsk_check check (((hsk >= 1) and (hsk <= 7)))
);

create index if not exists texts_hsk_pos_idx on public.texts using btree (hsk, "position");

alter table public.texts enable row level security;

create policy "texts admin delete" on public.texts
  as permissive for delete to authenticated
  using (is_admin());

create policy "texts admin insert" on public.texts
  as permissive for insert to authenticated
  with check (is_admin());

create policy "texts admin read" on public.texts
  as permissive for select to authenticated
  using (is_admin());

create policy "texts admin update" on public.texts
  as permissive for update to authenticated
  using (is_admin())
  with check (is_admin());

create policy "texts public read" on public.texts
  as permissive for select to anon, authenticated
  using (published);
