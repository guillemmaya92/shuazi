create or replace view public.vw_users_chars as
 select u.email,
    count(p.char_id) as chars
   from (char_progress p
     left join profiles u on ((u.id = p.user_id)))
  group by u.email;
