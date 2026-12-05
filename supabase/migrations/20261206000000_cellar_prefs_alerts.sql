-- Ma Cave : budget, profil de goût, recommandations, et alertes prix sur la liste d'envies.

-- 1) Préférences du foyer (une ligne par foyer)
create table public.cellar_prefs (
  household_id uuid primary key references public.households(id) on delete cascade,
  budget_eur numeric(8,2) check (budget_eur >= 0),          -- budget vin de l'année
  taste jsonb,                                               -- profil de goût calculé par Claude
  taste_at timestamptz,
  taste_count int not null default 0,                        -- nombre de dégustations prises en compte
  recos jsonb,                                               -- vins à découvrir
  recos_at timestamptz,
  updated_at timestamptz not null default now()
);
alter table public.cellar_prefs enable row level security;
create policy "members all" on public.cellar_prefs for all
  using (public.is_member(household_id)) with check (public.is_member(household_id));
grant select, insert, update, delete on public.cellar_prefs to authenticated, service_role;

-- 2) Alertes prix : prix cible et dernier prix vu sur internet
alter table public.cellar_wishlist
  add column target_price numeric(8,2) check (target_price >= 0),
  add column last_price numeric(8,2),
  add column last_price_at timestamptz,
  add column last_price_note text,
  add column last_price_url text,
  add column alert_sent_at timestamptz,   -- dernière notification « prix sous la cible »
  add column alert_sent_price numeric(8,2);

-- 3) Vérification des prix chaque lundi à 6 h UTC (≈ 7-8 h à Paris), notification si un prix passe sous la cible.
select cron.schedule('cave-alertes-prix', '0 6 * * 1', $$
  select net.http_post(
    url := 'https://teisvwgvxlnwdrerjwgh.supabase.co/functions/v1/cellar-reminders',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-reminder-key', (select decrypted_secret from vault.decrypted_secrets where name = 'reminder_key')),
    body := '{"slot":"prix"}'::jsonb,
    timeout_milliseconds := 300000)
$$);
