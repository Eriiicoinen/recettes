-- Ma Cave : liste d'envies (vins à acheter, goûtés ailleurs, à racheter) et bouteilles réservées.

create table public.cellar_wishlist (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  name text not null,
  color text check (color in ('rouge', 'blanc', 'rosé', 'bulles', 'doux', 'autre')),
  -- envie : ajout à la main · ailleurs : goûté au restaurant / chez des amis · racheter : bouteille finie
  -- équilibre / conseil : proposé par l'analyse de la cave
  source text not null default 'envie' check (source in ('envie', 'ailleurs', 'racheter', 'équilibre', 'conseil')),
  why text,
  rating int check (rating between 1 and 5),
  comment text,
  where_tasted text,
  label_url text,
  wine_id uuid references public.cellar_wines(id) on delete set null,
  done boolean not null default false,
  created_at timestamptz not null default now()
);
create index on public.cellar_wishlist (household_id, created_at desc);
alter table public.cellar_wishlist enable row level security;
create policy "members all" on public.cellar_wishlist for all
  using (public.is_member(household_id)) with check (public.is_member(household_id));
grant select, insert, update, delete on public.cellar_wishlist to authenticated;
alter publication supabase_realtime add table public.cellar_wishlist;

-- Bouteille gardée pour une occasion (« 40 ans de Julie », « à offrir ») : exclue des suggestions.
alter table public.cellar_bottles add column reserved_for text;

-- Annuler une sortie : remet la bouteille à sa place et efface la sortie (droits de l'appelant).
create or replace function public.cellar_undo_out(
  p_movement uuid, p_bottle uuid, p_rack uuid, p_row int, p_col int, p_reserved text default null
) returns void
language plpgsql security invoker set search_path = '' as $$
declare m public.cellar_movements;
begin
  delete from public.cellar_movements where id = p_movement and kind = 'out' returning * into m;
  if m.id is null then raise exception 'Sortie introuvable'; end if;
  insert into public.cellar_bottles (id, household_id, wine_id, rack_id, slot_row, slot_col, reserved_for)
  values (p_bottle, m.household_id, m.wine_id, p_rack,
    case when p_rack is null then null else p_row end, case when p_rack is null then null else p_col end, p_reserved);
end $$;
revoke execute on function public.cellar_undo_out(uuid, uuid, uuid, int, int, text) from public, anon;
grant execute on function public.cellar_undo_out(uuid, uuid, uuid, int, int, text) to authenticated;
