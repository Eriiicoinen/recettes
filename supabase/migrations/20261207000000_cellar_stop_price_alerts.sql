-- Alertes prix retirées de Ma Cave (recherche web trop coûteuse via l'API) : plus de vérification du lundi.
select cron.unschedule('cave-alertes-prix') where exists (select 1 from cron.job where jobname = 'cave-alertes-prix');
