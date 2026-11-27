-- admin_add_word: inserts a new word (plus any missing characters and 5 example
-- phrases) in ONE transaction. Called by the `add-word` Edge Function with the
-- admin's own access token; the DeepSeek-generated data arrives in `p`.
--
-- Run once in the Supabase SQL editor. Re-running is safe (create or replace).
--
-- Payload shape:
-- {
--   "word": "学习", "hsk": 1,
--   "pinyin": "xué xí", "meaning": "to learn, to study", "meaning_es": "aprender; estudiar", "pos": "v",
--   "chars":   [{ "char": "习", "pinyin": "xí", "meaning": "...", "meaning_es": "...", "pos": "v",
--                 "radical": "乙", "stroke": 3, "components": ["㇆", "冫"] }],   -- only chars missing from `chars`
--   "phrases": [{ "phrase": "他学习很努力。", "pinyin": "tā xuéxí hěn nǔlì", "meaning": "...", "meaning_es": "..." }]
-- }
--
-- Notes:
--  * ids have no default/sequence in these tables, so new ids are max(id)+1. An
--    advisory lock serialises concurrent calls so two admins can't take the same id.
--  * New rows get productive = max+1 (last rank) and frequency = 0 (no corpus data).
--  * words.stroke = sum of the strokes of every character; words.radical = radical
--    of the first character (same convention as the existing rows).
--  * chars.radical must match radicals.radical (FK). A value matching
--    radicals.traditional is mapped to its simplified form; anything else -> null.
--  * Components not present in `components` are ignored (never created).
--  * A phrase whose exact text already exists is reused (linked), not duplicated.

create or replace function public.admin_add_word(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_word      text := btrim(p->>'word');
  v_hsk       int  := (p->>'hsk')::int;
  v_word_id   int;
  v_char_id   int;
  v_phrase_id int;
  v_rad       text;
  v_stroke    int;
  v_first_rad text;
  c           jsonb;
  ph          jsonb;
  v_comp_ids  int[];
  v_new_chars jsonb := '[]'::jsonb;
  v_phrase_n  int := 0;
  v_row       jsonb;
begin
  if not public.is_admin() then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_word is null or v_word = '' or char_length(v_word) > 8 then
    raise exception 'Invalid word' using errcode = '22023';
  end if;
  if v_hsk is null or v_hsk not between 1 and 7 then
    raise exception 'Invalid HSK level' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtext('public.admin_add_word'));

  -- 1. The word must not exist yet.
  select to_jsonb(w) into v_row from words w where w.word = v_word limit 1;
  if v_row is not null then
    return jsonb_build_object('status', 'exists', 'word', v_row);
  end if;

  -- 2. Missing characters -> chars + component_char.
  for c in select * from jsonb_array_elements(coalesce(p->'chars', '[]'::jsonb)) loop
    continue when coalesce(c->>'char', '') = '' or char_length(c->>'char') <> 1;
    continue when exists (select 1 from chars where char = c->>'char');   -- created meanwhile

    select r.radical into v_rad
      from radicals r
     where r.radical = c->>'radical' or r.traditional = c->>'radical'
     order by (r.radical = c->>'radical') desc
     limit 1;

    select coalesce(max(id), 0) + 1 into v_char_id from chars;
    insert into chars (id, char, pinyin, meaning, meaning_es, radical, pos, hsk, stroke, productive, frequency)
    values (
      v_char_id, c->>'char', c->>'pinyin', c->>'meaning', c->>'meaning_es', v_rad, c->>'pos', v_hsk,
      nullif(c->>'stroke', '')::int,
      (select coalesce(max(productive), 0) + 1 from chars),
      0
    );

    select coalesce(array_agg(distinct co.id), '{}') into v_comp_ids
      from components co
     where co.component in (select jsonb_array_elements_text(coalesce(c->'components', '[]'::jsonb)));
    insert into component_char (id_component, id_char)
    select unnest(v_comp_ids), v_char_id
    on conflict do nothing;

    v_new_chars := v_new_chars || jsonb_build_array(
      (select to_jsonb(x) from chars x where x.id = v_char_id) || jsonb_build_object('components', to_jsonb(v_comp_ids))
    );
  end loop;

  -- Every character of the word must exist now.
  if exists (
    select 1 from regexp_split_to_table(v_word, '') ch
     where not exists (select 1 from chars where char = ch)
  ) then
    raise exception 'Missing character data for %', v_word using errcode = '22023';
  end if;

  -- 3. words + char_word.
  select sum(coalesce(c2.stroke, 0)) into v_stroke
    from regexp_split_to_table(v_word, '') ch
    join chars c2 on c2.char = ch;
  select c2.radical into v_first_rad from chars c2 where c2.char = left(v_word, 1);

  select coalesce(max(id), 0) + 1 into v_word_id from words;
  insert into words (id, word, pinyin, meaning, meaning_es, hsk, radical, pos, stroke, productive, frequency)
  values (
    v_word_id, v_word, p->>'pinyin', p->>'meaning', p->>'meaning_es', v_hsk, v_first_rad, p->>'pos',
    v_stroke,
    (select coalesce(max(productive), 0) + 1 from words),
    0
  );

  insert into char_word (id_char, id_word)
  select distinct c2.id, v_word_id
    from regexp_split_to_table(v_word, '') ch
    join chars c2 on c2.char = ch
  on conflict do nothing;

  -- 4. phrases + word_phrase.
  for ph in select * from jsonb_array_elements(coalesce(p->'phrases', '[]'::jsonb)) loop
    continue when coalesce(btrim(ph->>'phrase'), '') = '';
    select id into v_phrase_id from phrases where phrase = btrim(ph->>'phrase') order by id limit 1;
    if v_phrase_id is null then
      select coalesce(max(id), 0) + 1 into v_phrase_id from phrases;
      insert into phrases (id, phrase, pinyin, meaning, meaning_es, count)
      values (
        v_phrase_id, btrim(ph->>'phrase'), ph->>'pinyin', ph->>'meaning', ph->>'meaning_es',
        char_length(btrim(ph->>'phrase'))
      );
    end if;
    insert into word_phrase (id_word, id_phrase) values (v_word_id, v_phrase_id)
    on conflict do nothing;
    v_phrase_n := v_phrase_n + 1;
  end loop;

  return jsonb_build_object(
    'status',  'created',
    'word',    (select to_jsonb(w) from words w where w.id = v_word_id),
    'chars',   v_new_chars,
    'char_ids', (select coalesce(jsonb_agg(id_char), '[]'::jsonb) from char_word where id_word = v_word_id),
    'phrases', v_phrase_n
  );
end $$;

-- Only signed-in users may call it (and the is_admin() check inside rejects
-- everyone who isn't an admin). Supabase grants EXECUTE to anon by default.
revoke all on function public.admin_add_word(jsonb) from public, anon;
grant execute on function public.admin_add_word(jsonb) to authenticated;
