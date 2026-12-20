-- Notes de dégustation sur 20 au lieu de 1 à 5 étoiles.
-- Conversion des notes existantes : étoiles × 4 (5★ = 20/20, 4★ = 16/20…).
-- Une note sur 100 sans note principale devient sa note sur 20 (la note /100 n'est plus saisie).
-- Même migration dans les dépôts recettes et vins (deux projets Supabase).

alter table public.cellar_movements drop constraint if exists cellar_movements_rating_check;
update public.cellar_movements set rating = rating * 4 where rating between 1 and 5;
update public.cellar_movements set rating = greatest(1, least(20, round(score / 5.0)))
  where rating is null and score is not null;
alter table public.cellar_movements add constraint cellar_movements_rating_check check (rating between 1 and 20);

alter table public.cellar_wishlist drop constraint if exists cellar_wishlist_rating_check;
update public.cellar_wishlist set rating = rating * 4 where rating between 1 and 5;
alter table public.cellar_wishlist add constraint cellar_wishlist_rating_check check (rating between 1 and 20);
