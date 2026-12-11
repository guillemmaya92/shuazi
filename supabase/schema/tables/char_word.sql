create table if not exists public.char_word (
  id_char integer not null,
  id_word integer not null,
  constraint char_word_pkey primary key (id_char, id_word),
  constraint char_word_id_char_fkey foreign key (id_char) references public.chars(id),
  constraint char_word_id_word_fkey foreign key (id_word) references public.words(id)
);

create index if not exists char_word_id_char_idx on public.char_word using btree (id_char);
create index if not exists char_word_id_word_idx on public.char_word using btree (id_word);

alter table public.char_word enable row level security;

create policy "public read" on public.char_word
  as permissive for select to anon, authenticated
  using (true);
