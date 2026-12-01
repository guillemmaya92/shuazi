-- admin_delete_word: deletes a word from the dictionary, and whatever only that word was
-- using, in ONE transaction. Called from the app (word modal, admin mode) with the admin's
-- own session; the is_admin() check below is what protects it, not the UI.
--
-- Run once in the Supabase SQL editor. Re-running is safe (create or replace).
--
--   select public.admin_delete_word(123, true);    -- preview: what WOULD be deleted, nothing changes
--   select public.admin_delete_word(123);          -- delete
--
-- What it deletes (everything is looked up by id, so homographs are never mixed up):
--   1. the word's rows in word_phrase and char_word, its row in words, and every user's
--      progress for it (word_progress has no foreign key, so nothing else would clean it);
--   2. the example phrases that ONLY this word had (a phrase shared with another word stays);
--   3. each character of the word that no other word uses any more: its component_char rows,
--      every user's progress for it (char_progress) and its row in chars. A character is
--      kept while another word contains it, or while a word that is exactly that character
--      still exists.
-- Components and radicals are never deleted (they are shared building blocks).
--
-- Returns:
--   { status: 'not_found' }
--   { status: 'preview' | 'deleted', word: {...row}, deleted_chars: [{id, char}], kept_chars: n,
--     phrases_deleted: n, phrases_kept: n, word_progress: n, char_progress: n, component_links: n }
--
-- Uses the same advisory lock as admin_add_word, so adding and deleting words never overlap.

create or replace function public.admin_delete_word(p_id int, p_dry_run boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row        jsonb;
  v_char_ids   int[];
  v_phrase_ids int[];
  v_gone_ids   int[];
  v_gone       jsonb;
  v_gone_phr   int[];
  v_n_wprog    int;
  v_n_cprog    int;
  v_n_comp     int;
  v_result     jsonb;
begin
  if not public.is_admin() then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if p_id is null then
    raise exception 'Invalid word' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtext('public.admin_add_word'));

  select to_jsonb(w) into v_row from words w where w.id = p_id;
  if v_row is null then
    return jsonb_build_object('status', 'not_found');
  end if;

  select coalesce(array_agg(distinct cw.id_char), '{}') into v_char_ids
    from char_word cw where cw.id_word = p_id;
  select coalesce(array_agg(distinct wp.id_phrase), '{}') into v_phrase_ids
    from word_phrase wp where wp.id_word = p_id;

  -- Phrases that no other word has.
  select coalesce(array_agg(p.id), '{}') into v_gone_phr
    from phrases p
   where p.id = any(v_phrase_ids)
     and not exists (select 1 from word_phrase wp where wp.id_phrase = p.id and wp.id_word <> p_id);

  -- Characters that no other word uses.
  select coalesce(array_agg(c.id order by c.id), '{}'),
         coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'char', c.char) order by c.id), '[]'::jsonb)
    into v_gone_ids, v_gone
    from chars c
   where c.id = any(v_char_ids)
     and not exists (select 1 from char_word cw where cw.id_char = c.id and cw.id_word <> p_id)
     and not exists (select 1 from words w2 where w2.word = c.char and w2.id <> p_id);

  select count(*) into v_n_wprog from word_progress where word_id = p_id;
  select count(*) into v_n_cprog from char_progress where char_id = any(v_gone_ids);
  select count(*) into v_n_comp  from component_char where id_char = any(v_gone_ids);

  v_result := jsonb_build_object(
    'status',          case when p_dry_run then 'preview' else 'deleted' end,
    'word',            v_row,
    'deleted_chars',   v_gone,
    'kept_chars',      cardinality(v_char_ids) - cardinality(v_gone_ids),
    'phrases_deleted', cardinality(v_gone_phr),
    'phrases_kept',    cardinality(v_phrase_ids) - cardinality(v_gone_phr),
    'word_progress',   v_n_wprog,
    'char_progress',   v_n_cprog,
    'component_links', v_n_comp
  );
  if p_dry_run then
    return v_result;
  end if;

  delete from word_phrase   where id_word = p_id;
  delete from char_word     where id_word = p_id;
  delete from word_progress where word_id = p_id;
  delete from words         where id = p_id;
  delete from phrases       where id = any(v_gone_phr);
  delete from component_char where id_char = any(v_gone_ids);
  delete from char_progress where char_id = any(v_gone_ids);
  delete from chars         where id = any(v_gone_ids);

  return v_result;
end $$;

-- Only signed-in users may call it (and the is_admin() check inside rejects everyone who
-- isn't an admin). Supabase grants EXECUTE to anon by default.
revoke all on function public.admin_delete_word(int, boolean) from public, anon;
grant execute on function public.admin_delete_word(int, boolean) to authenticated;
