-- Function: ../functions/protect_is_admin.sql
create trigger protect_is_admin
  before insert or update on public.profiles
  for each row execute function public.protect_is_admin();
