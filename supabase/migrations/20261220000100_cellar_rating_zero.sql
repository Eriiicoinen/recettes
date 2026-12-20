-- Note sur 20 saisie au curseur : 0 devient possible (null = pas noté).
alter table public.cellar_movements drop constraint if exists cellar_movements_rating_check;
alter table public.cellar_movements add constraint cellar_movements_rating_check check (rating between 0 and 20);
alter table public.cellar_wishlist drop constraint if exists cellar_wishlist_rating_check;
alter table public.cellar_wishlist add constraint cellar_wishlist_rating_check check (rating between 0 and 20);
