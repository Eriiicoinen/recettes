// Vérifie que la fonction SQL public.period_of donne les mêmes périodes que supabase/functions/_shared/period.ts
// (utilisé par l'app et les fonctions). Rien n'est enregistré : tout se passe dans une transaction annulée.
//
// Usage (depuis le dossier recettes, Node 24+) : node supabase/tests/period_sql.mjs [ref du projet]
// Par défaut sur le projet d'Eric (teisvwgvxlnwdrerjwgh).
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addDaysISO, periodOf } from '../functions/_shared/period.ts'

const ref = process.argv[2] || 'teisvwgvxlnwdrerjwgh'

// Scénarios : jour de début de semaine + périodes personnalisées (cas limites : 1 jour, 28 jours, trous de 1 à 4 jours)
const SCENARIOS = [
  { dow: 1, stored: [] },
  { dow: 0, stored: [{ start: '2026-12-20', days: 10 }] },
  { dow: 1, stored: [{ start: '2026-12-14', days: 12 }] },
  { dow: 1, stored: [{ start: '2026-12-23', days: 7 }] },
  { dow: 1, stored: [{ start: '2026-12-25', days: 7 }] },
  { dow: 6, stored: [{ start: '2026-12-10', days: 5 }, { start: '2026-12-17', days: 5 }] },
  { dow: 3, stored: [{ start: '2026-12-02', days: 1 }, { start: '2027-01-11', days: 28 }] },
  { dow: 5, stored: [{ start: '2026-12-01', days: 3 }, { start: '2026-12-05', days: 2 }, { start: '2026-12-11', days: 4 }] },
]
const FIRST = '2026-11-01'
const NB_DAYS = 120

const lit = (s) => `'${s}'`
let sql = 'begin;\ncreate temp table _res (scenario int, day date, p_start date, p_days int);\n'
SCENARIOS.forEach((s, i) => {
  sql += `with h as (insert into public.households (name, week_start_dow) values ('test period_of ${i}', ${s.dow}) returning id),
p as (insert into public.periods (household_id, start, days) select h.id, x.start::date, x.days::int from h,
  (values ${s.stored.length ? s.stored.map((p) => `(${lit(p.start)}, ${p.days})`).join(', ') : "(null, null)"}) as x(start, days)
  where x.start is not null returning 1)
select count(*) from p;
insert into _res select ${i}, d::date, (public.period_of(h.id, d::date)).p_start, (public.period_of(h.id, d::date)).p_days
from public.households h, generate_series(${lit(FIRST)}::date, ${lit(FIRST)}::date + ${NB_DAYS - 1}, interval '1 day') d
where h.name = 'test period_of ${i}';
`
})
// Valeurs attendues (TypeScript) envoyées à la base ; seules les différences reviennent (le message de l'API est tronqué
// au-delà de quelques centaines de caractères). Le résultat sort dans le message d'erreur, ce qui annule la transaction.
const expectedRows = []
SCENARIOS.forEach((s, i) => {
  for (let d = 0; d < NB_DAYS; d++) {
    const day = addDaysISO(FIRST, d)
    const p = periodOf(day, s.dow, s.stored)
    expectedRows.push(`(${i}, ${lit(day)}, ${lit(p.start)}, ${p.days})`)
  }
})
sql += `create temp table _exp (scenario int, day date, p_start date, p_days int);
insert into _exp values ${expectedRows.join(', ')};
do $$ declare n int; d json; begin
  select count(*) into n from _res r join _exp e using (scenario, day);
  select json_agg(x) into d from (
    select json_build_array(e.scenario, e.day, r.p_start, r.p_days, e.p_start, e.p_days) x
    from _exp e left join _res r using (scenario, day)
    where r.p_start is distinct from e.p_start or r.p_days is distinct from e.p_days
    order by e.scenario, e.day limit 8) z;
  raise exception 'RESULTAT%', json_build_object('n', n, 'diffs', coalesce(d, '[]'::json));
end $$;
`

const dir = mkdtempSync(join(tmpdir(), 'period-'))
const file = join(dir, 'test.sql')
writeFileSync(file, sql)
let out = ''
try {
  out = execFileSync('npx', ['--no-install', 'supabase', 'db', 'query', `--remote=${ref}`, '--yes', '-f', file], { encoding: 'utf8', shell: true, stdio: ['ignore', 'pipe', 'pipe'] })
} catch (e) {
  out = `${e.stdout ?? ''}${e.stderr ?? ''}`
} finally {
  rmSync(dir, { recursive: true, force: true })
}
// Réponse de la CLI (JSON) → message de l'API (JSON dans le texte de l'erreur) → message Postgres
let pgMessage = ''
try {
  const cli = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1))
  const apiText = cli.error?.message ?? ''
  pgMessage = JSON.parse(apiText.slice(apiText.indexOf('{'))).message ?? ''
} catch { /* format inattendu : signalé juste en dessous */ }
const m = pgMessage.match(/RESULTAT(\{.*\})/s)
if (!m) { console.error(`Réponse inattendue :\n${(pgMessage || out).slice(0, 2000)}`); process.exit(2) }
const { n, diffs } = JSON.parse(m[1])
const total = SCENARIOS.length * NB_DAYS
for (const [i, day, sqlStart, sqlDays, tsStart, tsDays] of diffs) {
  console.log(`scénario ${i}, ${day} : SQL ${sqlStart} (${sqlDays} j) ≠ TypeScript ${tsStart} (${tsDays} j)`)
}
if (n !== total) { console.error(`${n} dates comparées au lieu de ${total}`); process.exit(2) }
console.log(diffs.length ? `Différences entre SQL et TypeScript (${diffs.length} premières ci-dessus)` : `OK : SQL et TypeScript identiques sur ${total} dates (${SCENARIOS.length} scénarios, du ${FIRST} au ${addDaysISO(FIRST, NB_DAYS - 1)})`)
process.exit(diffs.length ? 1 : 0)
