create or replace function public.account_lookup(p_email text)
 returns table(has_password boolean, providers text[])
 language sql
 security definer
 set search_path to 'public', 'auth'
as $function$
  select
    (u.encrypted_password is not null and u.encrypted_password <> '') as has_password,
    coalesce(array_agg(i.provider order by i.provider) filter (where i.provider is not null), '{}') as providers
  from auth.users u
  left join auth.identities i on i.user_id = u.id
  where lower(u.email) = lower(trim(p_email))
  group by u.id, u.encrypted_password;
$function$;
