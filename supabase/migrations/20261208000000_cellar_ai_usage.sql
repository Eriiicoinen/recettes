-- Ma Cave : coût de chaque appel à l'API Claude fait par la fonction cellar (une ligne par appel au modèle).
-- Écrit par la fonction avec la clé service ; chacun ne lit que ses propres appels.
create table public.cellar_ai_usage (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  user_id uuid references auth.users(id) on delete set null,
  request_id uuid not null,                 -- regroupe les appels d'une même demande de l'app
  action text not null,                     -- scan, pair, price_web…
  model text not null,
  input_tokens int not null default 0,
  output_tokens int not null default 0,
  cache_read_tokens int not null default 0,
  cache_write_tokens int not null default 0,
  web_searches int not null default 0,
  cost_usd numeric(10,6) not null           -- au prix public, calculé par la fonction
);
create index cellar_ai_usage_created on public.cellar_ai_usage (created_at desc);
alter table public.cellar_ai_usage enable row level security;
create policy "own read" on public.cellar_ai_usage for select using (user_id = auth.uid());
