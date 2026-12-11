create table if not exists public.reviews (
  id bigint generated always as identity not null,
  user_id uuid,
  email text,
  rating integer not null,
  comment text,
  lang text,
  created_at timestamp with time zone default now() not null,
  constraint reviews_pkey primary key (id),
  constraint reviews_rating_check check (((rating >= 1) and (rating <= 5))),
  constraint reviews_user_id_fkey foreign key (user_id) references auth.users(id) on delete set null
);

alter table public.reviews enable row level security;

create policy "anyone can insert reviews" on public.reviews
  as permissive for insert to anon, authenticated
  with check (((rating >= 1) and (rating <= 5)));
