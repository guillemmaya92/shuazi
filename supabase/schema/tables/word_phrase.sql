create table if not exists public.word_phrase (
  id_word integer not null,
  id_phrase integer not null,
  constraint word_phrase_pkey primary key (id_word, id_phrase),
  constraint word_phrase_id_phrase_fkey foreign key (id_phrase) references public.phrases(id),
  constraint word_phrase_id_word_fkey foreign key (id_word) references public.words(id)
);

create index if not exists word_phrase_id_phrase_idx on public.word_phrase using btree (id_phrase);
create index if not exists word_phrase_id_word_idx on public.word_phrase using btree (id_word);

alter table public.word_phrase enable row level security;

create policy "public read" on public.word_phrase
  as permissive for select to anon, authenticated
  using (true);
