-- Quota quotidien d'appels à Claude par utilisateur pour la fonction cellar (activé par les secrets
-- CELLAR_DAILY_LIMIT / CELLAR_DAILY_WEB_LIMIT ; sans secret, rien n'est compté ni bloqué).
-- Repris de la version autonome de Ma Cave (dépôt vins) pour que les deux projets aient le même schéma.
create table public.cellar_usage (
  user_id uuid not null references auth.users(id) on delete cascade,
  day date not null default current_date,
  calls int not null default 0,
  web int not null default 0,
  primary key (user_id, day)
);
alter table public.cellar_usage enable row level security;
create policy "own usage" on public.cellar_usage for select using (user_id = auth.uid());
grant select on public.cellar_usage to authenticated;
grant select, insert, update, delete on public.cellar_usage to service_role;

create or replace function public.cellar_use(p_web boolean) returns table (calls int, web int)
language sql security definer set search_path = '' as $$
  insert into public.cellar_usage as u (user_id, day, calls, web)
  values (auth.uid(), current_date, 1, case when p_web then 1 else 0 end)
  on conflict (user_id, day) do update set calls = u.calls + 1, web = u.web + case when p_web then 1 else 0 end
  returning u.calls, u.web
$$;
revoke execute on function public.cellar_use(boolean) from public, anon;
grant execute on function public.cellar_use(boolean) to authenticated, service_role;
