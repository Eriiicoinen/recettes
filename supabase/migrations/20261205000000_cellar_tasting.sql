-- Ma Cave : fiche de dégustation détaillée sur une sortie « bue » (arômes, structure en bouche, note sur 100, photo).
alter table public.cellar_movements
  add column score int check (score between 50 and 100),
  add column aromas text[] not null default '{}',
  add column structure jsonb,
  add column photo_url text;
