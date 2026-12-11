create or replace function public.is_admin()
 returns boolean
 language sql
 stable security definer
 set search_path to 'public'
as $function$
  select coalesce((select is_admin from public.profiles where id = auth.uid()), false);
$function$;
