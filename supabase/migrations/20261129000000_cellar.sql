-- Ma Cave (app sœur : https://eriiicoinen.github.io/cave/) : casiers, vins, bouteilles, mouvements.
-- Même foyer, mêmes règles RLS que Recettes. Spécification : dépôt « cave », SPEC.md.

-- Casiers : grilles de rangées × colonnes. Une bouteille occupe une case.
create table public.cellar_racks (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  name text not null,
  rows int not null check (rows between 1 and 30),
  cols int not null check (cols between 1 and 30),
  position int not null default 0,
  created_at timestamptz not null default now()
);
create index on public.cellar_racks (household_id, position);

-- Vin = une cuvée d'un millésime. Les champs devinés par Claude sont listés dans « estimated ».
create table public.cellar_wines (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  producer text,
  cuvee text,
  appellation text,
  region text,
  country text not null default 'France',
  -- mêmes styles que recipes.drinks (Recettes) pour rapprocher accords et cave
  color text not null check (color in ('rouge', 'blanc', 'rosé', 'bulles', 'doux', 'autre')),
  vintage int check (vintage between 1800 and 2200),
  grapes text[] not null default '{}',
  abv numeric(4,1),
  volume_cl int not null default 75 check (volume_cl > 0),
  -- fenêtre de garde, en années : prêt à boire → apogée → à boire avant
  drink_from int,
  peak_from int,
  peak_until int,
  drink_until int,
  serving_temp text,
  decant_minutes int check (decant_minutes >= 0),
  profile text,
  pairings jsonb not null default '[]'::jsonb check (jsonb_typeof(pairings) = 'array'),
  notes text,
  label_url text,
  estimated text[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (coalesce(producer, cuvee, appellation) is not null)
);
create index on public.cellar_wines (household_id);
create trigger cellar_wines_touch before update on public.cellar_wines
  for each row execute function public.touch_updated_at();

-- Une ligne par bouteille physique présente en cave (stock = nombre de lignes).
-- rack_id nul = pas encore rangée (ou casier supprimé) : slot_row/slot_col sont alors ignorés.
create table public.cellar_bottles (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  wine_id uuid not null references public.cellar_wines(id) on delete cascade,
  rack_id uuid references public.cellar_racks(id) on delete set null,
  slot_row int check (slot_row >= 0),
  slot_col int check (slot_col >= 0),
  added_at timestamptz not null default now(),
  check ((slot_row is null) = (slot_col is null))
);
create index on public.cellar_bottles (household_id);
create index on public.cellar_bottles (wine_id);
create unique index cellar_bottles_slot on public.cellar_bottles (rack_id, slot_row, slot_col) where rack_id is not null;

-- Historique : entrées et sorties. Une sortie « bue » porte aussi la dégustation (note, coup de cœur…).
create table public.cellar_movements (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  wine_id uuid not null references public.cellar_wines(id) on delete cascade,
  kind text not null check (kind in ('in', 'out')),
  reason text check (reason in ('bue', 'offerte', 'cassée', 'bouchonnée', 'autre')),
  quantity int not null default 1 check (quantity > 0),
  at timestamptz not null default now(),
  by_user uuid default auth.uid() references auth.users(id) on delete set null,
  week_item_id uuid references public.week_items(id) on delete set null,
  recipe_id uuid references public.recipes(id) on delete set null,
  dish text,
  rating int check (rating between 1 and 5),
  favorite boolean not null default false,
  rebuy boolean not null default false,
  comment text,
  check ((kind = 'out') = (reason is not null))
);
create index on public.cellar_movements (household_id, at desc);
create index on public.cellar_movements (wine_id);

alter table public.cellar_racks enable row level security;
alter table public.cellar_wines enable row level security;
alter table public.cellar_bottles enable row level security;
alter table public.cellar_movements enable row level security;
create policy "members all" on public.cellar_racks for all
  using (public.is_member(household_id)) with check (public.is_member(household_id));
create policy "members all" on public.cellar_wines for all
  using (public.is_member(household_id)) with check (public.is_member(household_id));
create policy "members all" on public.cellar_bottles for all
  using (public.is_member(household_id)) with check (public.is_member(household_id));
create policy "members all" on public.cellar_movements for all
  using (public.is_member(household_id)) with check (public.is_member(household_id));

grant select, insert, update, delete on
  public.cellar_racks, public.cellar_wines, public.cellar_bottles, public.cellar_movements
to authenticated;

-- Sortir une bouteille : retire la bouteille et enregistre la sortie en une seule fois (droits de l'appelant, RLS).
create or replace function public.cellar_take_out(
  p_bottle uuid, p_reason text default 'bue',
  p_week_item uuid default null, p_recipe uuid default null, p_dish text default null
) returns uuid
language plpgsql security invoker set search_path = '' as $$
declare b public.cellar_bottles; m uuid;
begin
  delete from public.cellar_bottles where id = p_bottle returning * into b;
  if b.id is null then raise exception 'Bouteille introuvable'; end if;
  insert into public.cellar_movements (household_id, wine_id, kind, reason, week_item_id, recipe_id, dish)
  values (b.household_id, b.wine_id, 'out', p_reason, p_week_item, p_recipe, p_dish)
  returning id into m;
  return m;
end $$;
revoke execute on function public.cellar_take_out(uuid, text, uuid, uuid, text) from public, anon;
grant execute on function public.cellar_take_out(uuid, text, uuid, uuid, text) to authenticated;

alter publication supabase_realtime add table
  public.cellar_racks, public.cellar_wines, public.cellar_bottles, public.cellar_movements;

-- Photos d'étiquettes : même principe que recipe-photos (1er dossier du chemin = id du foyer).
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('cellar-labels', 'cellar-labels', true, 3145728, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do nothing;

create policy "members read labels" on storage.objects for select to authenticated
  using (bucket_id = 'cellar-labels' and public.photo_household_ok(name));
create policy "members add labels" on storage.objects for insert to authenticated
  with check (bucket_id = 'cellar-labels' and public.photo_household_ok(name));
create policy "members delete labels" on storage.objects for delete to authenticated
  using (bucket_id = 'cellar-labels' and public.photo_household_ok(name));
