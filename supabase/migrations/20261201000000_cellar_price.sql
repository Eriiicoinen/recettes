-- Ma Cave : prix d'une bouteille, en euros. Estimé par Claude au scan (le champ figure alors dans « estimated »),
-- ou lu sur une facture, ou corrigé à la main.
alter table public.cellar_wines
  add column price_eur numeric(8,2) check (price_eur >= 0);
