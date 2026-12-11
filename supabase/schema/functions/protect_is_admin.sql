-- Trigger: ../triggers/protect_is_admin.sql
create or replace function public.protect_is_admin()
 returns trigger
 language plpgsql
as $function$
begin
  if coalesce(auth.role(), '') in ('authenticated', 'anon') then
    if tg_op = 'INSERT' then
      new.is_admin := false;
    elsif new.is_admin is distinct from old.is_admin then
      new.is_admin := old.is_admin;
    end if;
  end if;
  return new;
end $function$;
