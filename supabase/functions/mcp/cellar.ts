// Outils « Ma Cave » du connecteur Claude : consulter la cave, ajouter ou sortir des bouteilles, équilibre.
// Claude (dans la conversation) joue lui-même le sommelier : les outils renvoient l'inventaire, il choisit.
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2.119.2'

type Ctx = { db: SupabaseClient; householdId: string; userId: string }
const CAVE_URL = (Deno.env.get('CAVE_URL') || 'https://eriiicoinen.github.io/cave/') + '#'
const COLORS = ['rouge', 'blanc', 'rosé', 'bulles', 'doux', 'autre']
const text = (t: string) => ({ content: [{ type: 'text', text: t }] })
const norm = (s: string | null | undefined) =>
  (s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()

export const CELLAR_TOOLS = [
  {
    name: 'list_cellar',
    title: 'Voir la cave à vin',
    description: 'Renvoie les vins de la cave (Ma Cave) avec leur nombre de bouteilles, emplacement (casier et case), fenêtre de garde et style, du plus urgent à boire au moins urgent. À utiliser pour « qu\'est-ce que j\'ouvre ce soir ? », un accord mets-vin avec ce que l\'utilisateur a, ou un repas avec invités : choisis toi-même parmi ces vins (en priorité ceux à boire vite) et indique où trouver la bouteille.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        query: { type: 'string', description: 'Filtre facultatif : appellation, domaine, région, cépage, millésime' },
        color: { type: 'string', enum: COLORS },
      },
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'add_bottles',
    title: 'Ajouter des bouteilles à la cave',
    description: 'Ajoute des bouteilles d\'un vin dans Ma Cave (ex. après un achat, à partir d\'une photo d\'étiquette ou d\'une facture). Si le même vin (appellation + domaine + millésime) existe déjà, les bouteilles s\'ajoutent à sa fiche. Les bouteilles sont rangées automatiquement dans les premières cases libres (l\'utilisateur peut les déplacer dans l\'app). Complète la fenêtre de garde et le style avec tes connaissances.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['color', 'quantity'],
      properties: {
        producer: { type: 'string', description: 'Domaine / château' },
        appellation: { type: 'string' },
        cuvee: { type: 'string' },
        vintage: { type: 'integer' },
        color: { type: 'string', enum: COLORS, description: 'bulles = effervescent ; doux = moelleux/liquoreux' },
        region: { type: 'string', description: 'Pour la France : Alsace, Beaujolais, Bordeaux, Bourgogne, Champagne, Corse, Jura, Languedoc, Lorraine, Provence, Roussillon, Savoie, Sud-Ouest, Loire, Rhône' },
        country: { type: 'string', description: 'Défaut : France' },
        grapes: { type: 'array', items: { type: 'string' } },
        drink_from: { type: 'integer', description: 'Année à partir de laquelle il est prêt' },
        peak_from: { type: 'integer' },
        peak_until: { type: 'integer' },
        drink_until: { type: 'integer', description: 'À boire avant (année)' },
        serving_temp: { type: 'string', description: 'Ex. « 16-17 °C »' },
        profile: { type: 'string', description: 'Style en quelques mots' },
        quantity: { type: 'integer', minimum: 1, maximum: 48 },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'remove_bottle',
    title: 'Sortir une bouteille de la cave',
    description: 'Retire une bouteille de Ma Cave (bue, offerte, cassée, bouchonnée) et l\'enregistre dans le journal, avec le plat et une note si l\'utilisateur les donne. Identifie le vin avec wine_id (obtenu par list_cellar) ou une recherche.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        wine_id: { type: 'string' },
        query: { type: 'string', description: 'Si pas de wine_id : appellation, domaine, millésime…' },
        reason: { type: 'string', enum: ['bue', 'offerte', 'cassée', 'bouchonnée', 'autre'], description: 'Défaut : bue' },
        dish: { type: 'string', description: 'Plat servi avec' },
        rating: { type: 'integer', minimum: 0, maximum: 20, description: 'Note sur 20' },
        comment: { type: 'string' },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'cellar_journal',
    title: 'Journal de dégustation et équilibre de la cave',
    description: 'Renvoie les bouteilles bues récemment (avec plat, note, coups de cœur), la répartition de la cave par couleur et région, et la liste d\'envies. Utile pour conseiller des achats, retrouver « le super vin du réveillon » ou équilibrer la cave.',
    inputSchema: { type: 'object', additionalProperties: false, properties: { months: { type: 'integer', minimum: 1, maximum: 60, description: 'Période du journal en mois (défaut 12)' } } },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
]

type WineRow = {
  id: string; producer: string | null; cuvee: string | null; appellation: string | null; region: string | null; country: string; color: string
  vintage: number | null; grapes: string[]; drink_from: number | null; peak_from: number | null; peak_until: number | null; drink_until: number | null
  serving_temp: string | null; profile: string | null
  cellar_bottles: { id: string; rack_id: string | null; slot_row: number | null; slot_col: number | null; reserved_for: string | null }[]
}
const title = (w: Pick<WineRow, 'appellation' | 'cuvee' | 'producer' | 'vintage'>) =>
  `${[w.appellation, w.cuvee].filter(Boolean).join(' · ') || w.producer || 'Vin'}${w.vintage ? ` ${w.vintage}` : ''}`

function gardeOf(w: WineRow, y = new Date().getFullYear()) {
  if (w.drink_until && y > w.drink_until) return { k: 0, t: `passé (limite ${w.drink_until}) : à boire d'urgence` }
  if (w.drink_until && y >= w.drink_until) return { k: 1, t: 'à boire cette année' }
  if (w.peak_from && w.peak_until && y >= w.peak_from && y <= w.peak_until) return { k: 2, t: `à son apogée (${w.peak_from}–${w.peak_until})` }
  if (w.drink_from && y < w.drink_from) return { k: 9, t: `à garder (prêt en ${w.drink_from})` }
  if (!w.drink_from && !w.drink_until) return { k: 5, t: 'garde inconnue' }
  return { k: 3, t: `prêt${w.drink_until ? ` jusqu'en ${w.drink_until}` : ''}` }
}

async function loadWines(ctx: Ctx) {
  const [{ data: wines, error }, { data: racks }] = await Promise.all([
    ctx.db.from('cellar_wines').select('id, producer, cuvee, appellation, region, country, color, vintage, grapes, drink_from, peak_from, peak_until, drink_until, serving_temp, profile, cellar_bottles(id, rack_id, slot_row, slot_col, reserved_for)').eq('household_id', ctx.householdId),
    ctx.db.from('cellar_racks').select('id, name, rows, cols, position').eq('household_id', ctx.householdId).order('position'),
  ])
  if (error) throw error
  return { wines: (wines ?? []) as WineRow[], racks: (racks ?? []) as { id: string; name: string; rows: number; cols: number }[] }
}

const place = (b: WineRow['cellar_bottles'][number], racks: { id: string; name: string }[]) => {
  const r = racks.find((x) => x.id === b.rack_id)
  return r && b.slot_row != null && b.slot_col != null ? `${r.name} ${String.fromCharCode(65 + b.slot_row)}${b.slot_col + 1}` : 'à ranger'
}

function search(wines: WineRow[], q: string) {
  const words = norm(q).split(' ').filter(Boolean)
  return wines.filter((w) => {
    const hay = norm([w.producer, w.cuvee, w.appellation, w.region, w.country, w.color, w.vintage, w.grapes.join(' '), w.profile].join(' '))
    return words.every((t) => hay.includes(t))
  })
}

async function listCellar(ctx: Ctx, a: Record<string, unknown>) {
  const { wines, racks } = await loadWines(ctx)
  let list = wines.filter((w) => w.cellar_bottles.length)
  if (typeof a.query === 'string' && a.query.trim()) list = search(list, a.query)
  if (typeof a.color === 'string') list = list.filter((w) => w.color === a.color)
  if (!list.length) return text(wines.length ? 'Aucun vin ne correspond dans la cave.' : 'La cave est vide (ou Ma Cave n\'est pas encore utilisée).')
  list.sort((x, y) => gardeOf(x).k - gardeOf(y).k)
  const total = list.reduce((n, w) => n + w.cellar_bottles.length, 0)
  const lines = list.map((w) => {
    const g = gardeOf(w)
    const reserved = w.cellar_bottles.filter((b) => b.reserved_for).map((b) => b.reserved_for)
    return `- ${title(w)} (${w.color}${w.producer ? `, ${w.producer}` : ''}${w.region ? `, ${w.region}` : ''}) ×${w.cellar_bottles.length} — ${g.t}` +
      `${w.grapes.length ? ` — ${w.grapes.join(', ')}` : ''}${w.profile ? ` — ${w.profile}` : ''}${w.serving_temp ? ` — service ${w.serving_temp}` : ''}` +
      ` — où : ${w.cellar_bottles.map((b) => place(b, racks)).join(', ')}${reserved.length ? ` — réservée(s) : ${reserved.join(', ')}` : ''}` +
      ` [wine_id=${w.id}] ${CAVE_URL}/vin/${w.id}`
  })
  return text(`${total} bouteille(s) :\n${lines.join('\n')}`)
}

async function addBottles(ctx: Ctx, a: Record<string, unknown>) {
  const s = (k: string) => (typeof a[k] === 'string' && (a[k] as string).trim() ? (a[k] as string).trim() : null)
  const n = (k: string) => (Number.isInteger(a[k]) ? a[k] as number : null)
  const color = COLORS.includes(String(a.color)) ? String(a.color) : 'autre'
  const quantity = Math.max(1, Math.min(48, Number(a.quantity) || 1))
  if (!s('appellation') && !s('producer') && !s('cuvee')) throw new Error('Indique au moins l\'appellation ou le domaine.')
  const { wines, racks } = await loadWines(ctx)
  const same = wines.find((w) => w.vintage === n('vintage') && norm(w.appellation) === norm(s('appellation')) && norm(w.producer) === norm(s('producer')) && norm(w.cuvee) === norm(s('cuvee')))
  let wineId = same?.id
  if (!wineId) {
    const fields = {
      household_id: ctx.householdId, producer: s('producer'), appellation: s('appellation'), cuvee: s('cuvee'), vintage: n('vintage'), color,
      region: s('region'), country: s('country') ?? 'France', grapes: Array.isArray(a.grapes) ? (a.grapes as unknown[]).map(String) : [],
      drink_from: n('drink_from'), peak_from: n('peak_from'), peak_until: n('peak_until'), drink_until: n('drink_until'),
      serving_temp: s('serving_temp'), profile: s('profile'), estimated: ['drink_from', 'peak_from', 'peak_until', 'drink_until'],
    }
    const { data, error } = await ctx.db.from('cellar_wines').insert(fields).select('id').single()
    if (error) throw error
    wineId = data.id as string
  }
  // Premières cases libres, casier par casier
  const taken = new Set(wines.flatMap((w) => w.cellar_bottles).filter((b) => b.rack_id).map((b) => `${b.rack_id}:${b.slot_row}:${b.slot_col}`))
  const free: { rack_id: string; slot_row: number; slot_col: number }[] = []
  for (const r of racks) for (let row = 0; row < r.rows; row++) for (let col = 0; col < r.cols; col++) {
    if (!taken.has(`${r.id}:${row}:${col}`)) free.push({ rack_id: r.id, slot_row: row, slot_col: col })
  }
  const rows = Array.from({ length: quantity }, (_, i) => ({ household_id: ctx.householdId, wine_id: wineId, ...(free[i] ?? {}) }))
  const { error } = await ctx.db.from('cellar_bottles').insert(rows)
  if (error) throw error
  await ctx.db.from('cellar_movements').insert({ household_id: ctx.householdId, wine_id: wineId, kind: 'in', quantity, by_user: ctx.userId })
  const placed = rows.map((r) => ('rack_id' in r && r.rack_id ? place({ id: '', reserved_for: null, ...(r as { rack_id: string; slot_row: number; slot_col: number }) }, racks) : 'à ranger'))
  return text(`${quantity} bouteille(s) de ${title({ appellation: s('appellation'), cuvee: s('cuvee'), producer: s('producer'), vintage: n('vintage') })} ajoutée(s)${same ? ' à la fiche existante' : ''} : ${placed.join(', ')}. ${CAVE_URL}/vin/${wineId}`)
}

async function removeBottle(ctx: Ctx, a: Record<string, unknown>) {
  const { wines, racks } = await loadWines(ctx)
  const stocked = wines.filter((w) => w.cellar_bottles.length)
  let matches = typeof a.wine_id === 'string' ? stocked.filter((w) => w.id === a.wine_id) : []
  if (!matches.length && typeof a.query === 'string') matches = search(stocked, a.query)
  if (!matches.length) throw new Error('Vin introuvable dans la cave : utilise list_cellar pour trouver son wine_id.')
  if (matches.length > 1) return text(`Plusieurs vins correspondent, précise lequel (wine_id) :\n${matches.map((w) => `- ${title(w)} [wine_id=${w.id}]`).join('\n')}`)
  const w = matches[0]
  const b = w.cellar_bottles.find((x) => !x.reserved_for) ?? w.cellar_bottles[0]
  const reason = ['bue', 'offerte', 'cassée', 'bouchonnée', 'autre'].includes(String(a.reason)) ? String(a.reason) : 'bue'
  const { error } = await ctx.db.from('cellar_bottles').delete().eq('id', b.id)
  if (error) throw error
  const rating = Number.isInteger(a.rating) && (a.rating as number) >= 0 && (a.rating as number) <= 20 ? a.rating as number : null
  await ctx.db.from('cellar_movements').insert({
    household_id: ctx.householdId, wine_id: w.id, kind: 'out', reason, by_user: ctx.userId,
    dish: typeof a.dish === 'string' ? a.dish : null, rating, favorite: (rating ?? 0) >= 18, comment: typeof a.comment === 'string' ? a.comment : null,
  })
  return text(`Sortie : ${title(w)} (${place(b, racks)}). Il en reste ${w.cellar_bottles.length - 1}.`)
}

async function cellarJournal(ctx: Ctx, a: Record<string, unknown>) {
  const months = Math.max(1, Math.min(60, Number(a.months) || 12))
  const since = new Date(Date.now() - months * 30 * 86400000).toISOString()
  const [{ wines }, { data: moves }, { data: wishes }] = await Promise.all([
    loadWines(ctx),
    ctx.db.from('cellar_movements').select('at, reason, dish, rating, favorite, rebuy, comment, wine_id').eq('household_id', ctx.householdId).eq('kind', 'out').gte('at', since).order('at', { ascending: false }).limit(200),
    ctx.db.from('cellar_wishlist').select('name, source, why, rating, done').eq('household_id', ctx.householdId).eq('done', false),
  ])
  const byId = new Map(wines.map((w) => [w.id, w]))
  const journal = (moves ?? []).map((m) => {
    const w = byId.get(m.wine_id)
    return `- ${m.at.slice(0, 10)} ${m.reason} : ${w ? title(w) : '?'}${m.dish ? ` avec ${m.dish}` : ''}${m.rating != null ? ` — ${m.rating}/20` : ''}${m.favorite ? ' — coup de cœur' : ''}${m.rebuy ? ' — à racheter' : ''}${m.comment ? ` — « ${m.comment} »` : ''}`
  })
  const count = (f: (w: WineRow) => string) => {
    const m = new Map<string, number>()
    for (const w of wines) if (w.cellar_bottles.length) m.set(f(w), (m.get(f(w)) ?? 0) + w.cellar_bottles.length)
    return [...m.entries()].sort((x, y) => y[1] - x[1]).map(([k, n]) => `${k} ${n}`).join(', ') || '—'
  }
  return text([
    `Cave par couleur : ${count((w) => w.color)}`,
    `Cave par région : ${count((w) => w.region ?? w.country)}`,
    `\nJournal (${months} mois) :\n${journal.join('\n') || '(rien)'}`,
    `\nEnvies / à acheter :\n${(wishes ?? []).map((x) => `- ${x.name} (${x.source}${x.why ? `, ${x.why}` : ''})`).join('\n') || '(rien)'}`,
  ].join('\n'))
}

export async function callCellarTool(name: string, ctx: Ctx, args: Record<string, unknown>) {
  if (name === 'list_cellar') return await listCellar(ctx, args)
  if (name === 'add_bottles') return await addBottles(ctx, args)
  if (name === 'remove_bottle') return await removeBottle(ctx, args)
  if (name === 'cellar_journal') return await cellarJournal(ctx, args)
  return null
}
