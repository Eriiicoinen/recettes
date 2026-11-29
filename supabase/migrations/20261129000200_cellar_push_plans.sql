-- Ma Cave : notifications et bouteilles prévues pour les repas.

-- 1) Abonnements push : chaque app (Recettes, Ma Cave) a son propre service worker, donc ses propres abonnements.
alter table public.push_subscriptions add column app text not null default 'recettes' check (app in ('recettes', 'cave'));

-- 2) Bouteille prévue pour un repas (« pour ce soir », plan des vins de la semaine) : sert aux rappels de service.
create table public.cellar_plans (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  day date not null,
  meal text not null default 'soir' check (meal in ('midi', 'soir')),
  wine_id uuid not null references public.cellar_wines(id) on delete cascade,
  week_item_id uuid references public.week_items(id) on delete set null,
  dish text,
  why text,
  created_at timestamptz not null default now(),
  unique (household_id, day, meal)
);
alter table public.cellar_plans enable row level security;
create policy "members all" on public.cellar_plans for all
  using (public.is_member(household_id)) with check (public.is_member(household_id));
grant select, insert, update, delete on public.cellar_plans to authenticated, service_role;
alter publication supabase_realtime add table public.cellar_plans;

-- 3) Rappels Ma Cave : le matin (note de la veille, alerte de garde le 1er du mois) et en fin d'après-midi (service).
-- Heures UTC : 7 h ≈ 8-9 h et 15 h ≈ 16-17 h à Paris. La clé est lue dans le coffre (même clé que les rappels Recettes).
select cron.schedule('cave-rappels-matin', '0 7 * * *', $$
  select net.http_post(
    url := 'https://teisvwgvxlnwdrerjwgh.supabase.co/functions/v1/cellar-reminders',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-reminder-key', (select decrypted_secret from vault.decrypted_secrets where name = 'reminder_key')),
    body := '{"slot":"matin"}'::jsonb)
$$);
select cron.schedule('cave-rappels-soir', '0 15 * * *', $$
  select net.http_post(
    url := 'https://teisvwgvxlnwdrerjwgh.supabase.co/functions/v1/cellar-reminders',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-reminder-key', (select decrypted_secret from vault.decrypted_secrets where name = 'reminder_key')),
    body := '{"slot":"soir"}'::jsonb)
$$);
