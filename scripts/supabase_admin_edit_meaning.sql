-- Lets admins (profiles.is_admin, via public.is_admin()) edit the dictionary from the app:
-- the "meaning" editor in the detail modals of chars, words, radicals, components and phrases.
--
-- Until now these tables only had a public SELECT policy, so every UPDATE from the app
-- matched 0 rows. Requires public.is_admin() (scripts/supabase_texts_insert.sql).
-- Run once in the Supabase SQL editor. Re-running is safe.
--
-- Only UPDATE is opened (no insert/delete: new words go through admin_add_word).

do $$
declare t text;
begin
  foreach t in array array['chars', 'words', 'radicals', 'components', 'phrases'] loop
    execute format('drop policy if exists "admin update" on public.%I', t);
    execute format(
      'create policy "admin update" on public.%I for update to authenticated '
      'using (public.is_admin()) with check (public.is_admin())', t);
  end loop;
end $$;
