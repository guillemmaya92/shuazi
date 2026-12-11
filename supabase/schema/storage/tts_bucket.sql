insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('tts', 'tts', true, 1048576, array['audio/mpeg', 'application/json'])
on conflict (id) do nothing;

create policy "tts admin delete audio" on storage.objects
  as permissive for delete to authenticated
  using (((bucket_id = 'tts'::text) and ((name ~~ 'texts/%'::text) or (name ~~ 'v1/%'::text)) and is_admin()));
