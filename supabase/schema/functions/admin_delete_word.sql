create or replace function public.admin_delete_word(p_id integer, p_dry_run boolean default false)
 returns jsonb
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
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
end $function$;
