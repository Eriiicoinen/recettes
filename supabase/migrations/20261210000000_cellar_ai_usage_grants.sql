-- cellar_ai_usage : droits explicites (les nouvelles tables n'en reçoivent pas d'office).
-- Les comptes connectés lisent leurs propres lignes (plafond de dépense de la fonction cellar) ; seule la clé service écrit.
grant select on public.cellar_ai_usage to authenticated;
grant select, insert, delete on public.cellar_ai_usage to service_role;
