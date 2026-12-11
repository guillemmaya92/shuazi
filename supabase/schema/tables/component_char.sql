create table if not exists public.component_char (
  id_component integer not null,
  id_char integer not null,
  constraint component_char_pkey primary key (id_component, id_char),
  constraint component_char_id_char_fkey foreign key (id_char) references public.chars(id),
  constraint component_char_id_component_fkey foreign key (id_component) references public.components(id)
);

create index if not exists component_char_id_char_idx on public.component_char using btree (id_char);
create index if not exists component_char_id_component_idx on public.component_char using btree (id_component);

alter table public.component_char enable row level security;

create policy "public read" on public.component_char
  as permissive for select to anon, authenticated
  using (true);
