// Ma Cave : le sommelier. Toutes les requêtes passent par les droits de l'utilisateur connecté (RLS).
// POST { action: 'scan', image: { media_type, data } }            → { wine }   (lecture d'étiquette + fiche enrichie)
// POST { action: 'pair', dish, recipe_id? }                        → { picks, buy, tip }   (quel vin de ma cave avec ce plat)
// POST { action: 'cook', wine_id }                                 → { recipes, ideas }    (que cuisiner avec ce vin)
// POST { action: 'balance' }                                       → { summary, gaps, buy } (équilibre de la cave)
// POST { action: 'event', guests, menu }                           → { plan, missing, tip } (repas avec invités)
import Anthropic from 'npm:@anthropic-ai/sdk@1.10.0'
import { zodOutputFormat } from 'npm:@anthropic-ai/sdk@1.10.0/helpers/zod'
import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2.119.2'
import { z } from 'npm:zod@4.6.7'

// Modèles modifiables sans redéployer (secrets Supabase) :
// - CELLAR_MODEL : accords, cuisine, équilibre, invités. Haiku 5.5, le moins cher (~0,10 $ / 0,50 $ par million de tokens).
// - CELLAR_SCAN_MODEL : lecture d'étiquette + fenêtre de garde. Haiku 5.5 aussi (claude-sonnet-5-5 si la lecture manque de précision).
const MODEL = Deno.env.get('CELLAR_MODEL') || 'claude-haiku-5-5'
const SCAN_MODEL = Deno.env.get('CELLAR_SCAN_MODEL') || 'claude-haiku-5-5'

const COLORS = ['rouge', 'blanc', 'rosé', 'bulles', 'doux', 'autre'] as const
// Régions françaises (mêmes noms que l'app, pour la carte « Tour de France »)
const REGIONS = ['Alsace', 'Beaujolais', 'Bordeaux', 'Bourgogne', 'Champagne', 'Corse', 'Jura', 'Languedoc', 'Lorraine',
  'Provence', 'Roussillon', 'Savoie', 'Sud-Ouest', 'Loire', 'Rhône']
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } })

class UserError extends Error {}

const anthropic = new Anthropic({ apiKey: Deno.env.get('ANTHROPIC_API_KEY') })

const SOMMELIER = `Tu es le caviste et sommelier personnel d'un amateur de vin français qui a une petite cave (moins de 50 bouteilles).
Tu parles français, avec un ton chaleureux et concret, sans jargon inutile. Tes raisons tiennent en une phrase courte.`

/** Appel Claude avec réponse structurée ; erreurs lisibles pour l'utilisateur. */
async function ask<T extends z.ZodType>(schema: T, system: string, content: Anthropic.ContentBlockParam[], effort: 'low' | 'medium' = 'low', model = MODEL): Promise<z.infer<T>> {
  const response = await anthropic.messages.parse({
    model,
    max_tokens: 16000,
    output_config: { effort, format: zodOutputFormat(schema) },
    system,
    messages: [{ role: 'user', content }],
  })
  if (response.stop_reason === 'refusal') throw new UserError('Claude n\'a pas pu traiter cette demande.')
  if (response.stop_reason === 'max_tokens') throw new UserError('Réponse trop longue, réessaie.')
  if (!response.parsed_output) throw new UserError('Réponse illisible, réessaie.')
  return response.parsed_output
}

// ------------------------------------------------------------------ scan

const wineSchema = z.object({
  readable: z.boolean().describe('false si la photo ne montre pas une étiquette de vin lisible'),
  producer: z.string().nullable().describe('Domaine, château ou producteur'),
  cuvee: z.string().nullable().describe('Nom de la cuvée s\'il y en a une, sinon null'),
  appellation: z.string().nullable().describe('Appellation (AOC/AOP/IGP), ex. « Crozes-Hermitage », « Chablis Premier Cru »'),
  region: z.string().nullable().describe(`Pour un vin français, exactement une de : ${REGIONS.join(', ')}. Sinon la région du pays.`),
  country: z.string().describe('Pays, ex. « France »'),
  color: z.enum(COLORS).describe('bulles = effervescent (champagne, crémant…) ; doux = moelleux, liquoreux, VDN'),
  vintage: z.number().int().nullable().describe('Millésime ; null si non millésimé ou illisible'),
  grapes: z.array(z.string()).describe('Cépages (lus ou typiques de l\'appellation)'),
  abv: z.number().nullable().describe('Degré d\'alcool en %'),
  volume_cl: z.number().int().describe('Contenance en cl, 75 par défaut'),
  drink_from: z.number().int().nullable().describe('Année à partir de laquelle il est agréable à boire'),
  peak_from: z.number().int().nullable().describe('Début de l\'apogée (année)'),
  peak_until: z.number().int().nullable().describe('Fin de l\'apogée (année)'),
  drink_until: z.number().int().nullable().describe('À boire avant (année)'),
  serving_temp: z.string().nullable().describe('Température de service, ex. « 16-17 °C »'),
  decant_minutes: z.number().int().nullable().describe('Minutes d\'aération conseillées ; 0 ou null si inutile'),
  profile: z.string().nullable().describe('Style en quelques mots, ex. « rouge souple et fruité », « blanc sec minéral »'),
  pairings: z.array(z.object({ name: z.string(), why: z.string() })).describe('3 plats qui iraient bien'),
  notes: z.string().nullable().describe('Une ou deux phrases pour présenter le vin (domaine, terroir) ; null si rien d\'utile'),
  estimated: z.array(z.string()).describe('Noms des champs NON lus sur l\'étiquette mais déduits (ex. ["grapes","drink_from","peak_from","peak_until","drink_until","serving_temp","decant_minutes","profile"])'),
})

async function scan(body: { image?: { media_type?: string; data?: string } }) {
  const im = body.image
  if (!im?.data || !IMAGE_TYPES.includes(im.media_type as typeof IMAGE_TYPES[number])) throw new UserError('Photo manquante ou format non pris en charge.')
  if (im.data.length > 7_000_000) throw new UserError('Photo trop lourde.')
  const year = new Date().getFullYear()
  const wine = await ask(wineSchema, `${SOMMELIER}
Tu lis l'étiquette d'une bouteille en photo et tu remplis sa fiche de cave.
- Recopie fidèlement ce qui est écrit (domaine, cuvée, appellation, millésime, degré, contenance). Ce qui est illisible reste null plutôt qu'inventé.
- Complète avec tes connaissances ce qui n'est pas sur l'étiquette : région, cépages typiques, fenêtre de garde (années, en tenant compte du millésime et du style ; nous sommes en ${year}), température de service, aération, style, 3 accords. Liste ces champs dans « estimated ».
- Si la photo n'est pas une étiquette de vin, readable = false.`, [
    { type: 'image', source: { type: 'base64', media_type: im.media_type as typeof IMAGE_TYPES[number], data: im.data } },
    { type: 'text', text: 'Fiche de ce vin.' },
  ], 'medium', SCAN_MODEL)
  if (!wine.readable) throw new UserError('Je ne lis pas d\'étiquette de vin sur cette photo. Rapproche-toi et évite les reflets.')
  return { wine }
}

// ------------------------------------------------------------------ inventaire

type InvWine = {
  id: string; producer: string | null; cuvee: string | null; appellation: string | null; region: string | null; color: string
  vintage: number | null; grapes: string[]; drink_from: number | null; peak_from: number | null; peak_until: number | null; drink_until: number | null
  serving_temp: string | null; decant_minutes: number | null; profile: string | null
  cellar_bottles: { id: string; reserved_for: string | null }[]
}

async function inventory(db: SupabaseClient, includeReserved = false) {
  const { data, error } = await db.from('cellar_wines')
    .select('id, producer, cuvee, appellation, region, color, vintage, grapes, drink_from, peak_from, peak_until, drink_until, serving_temp, decant_minutes, profile, cellar_bottles(id, reserved_for)')
  if (error) throw error
  const wines = (data as InvWine[]).map((w) => ({ ...w, free: w.cellar_bottles.filter((b) => includeReserved || !b.reserved_for).length }))
    .filter((w) => w.free > 0)
  const year = new Date().getFullYear()
  const lines = wines.map((w) => {
    const name = [w.appellation, w.cuvee, w.producer].filter(Boolean).join(' · ')
    const garde = w.drink_until && year > w.drink_until ? 'PASSÉ, à boire d\'urgence'
      : w.drink_until && year >= w.drink_until ? 'à boire cette année'
      : w.drink_from && year < w.drink_from ? `à garder jusqu'en ${w.drink_from}`
      : w.peak_from && w.peak_until && year >= w.peak_from && year <= w.peak_until ? 'à son apogée' : 'prêt'
    return `- id=${w.id} | ${w.color} | ${name} ${w.vintage ?? 'NM'} | ${w.region ?? '?'} | ${w.grapes.join(', ') || '?'} | ${w.profile ?? ''} | garde : ${garde} | ${w.free} bouteille(s)`
  })
  return { wines, text: lines.join('\n') || '(cave vide)' }
}

// ------------------------------------------------------------------ accords

const pairSchema = z.object({
  picks: z.array(z.object({ wine_id: z.string(), why: z.string() })).describe('0 à 3 vins DE LA CAVE, du meilleur au moins bon ; uniquement des id de la liste'),
  buy: z.object({ name: z.string(), color: z.enum(COLORS), why: z.string() }).nullable().describe('Le vin idéal à acheter si rien dans la cave ne va vraiment ; sinon null'),
  tip: z.string().nullable().describe('Conseil de service court (température, carafe) pour le premier choix'),
})

async function pair(db: SupabaseClient, body: { dish?: string; recipe_id?: string }) {
  const dish = body.dish?.trim()
  if (!dish) throw new UserError('Quel plat ?')
  let details = ''
  if (body.recipe_id) {
    const { data: r } = await db.from('recipes')
      .select('name, category, recipe_ingredients(ingredients(name))').eq('id', body.recipe_id).maybeSingle()
    if (r) details = `Catégorie : ${r.category}. Ingrédients : ${(r.recipe_ingredients as unknown as { ingredients: { name: string } }[]).map((x) => x.ingredients.name).join(', ')}`
  }
  const inv = await inventory(db)
  const out = await ask(pairSchema, `${SOMMELIER}
Choisis dans SA cave les bouteilles qui vont le mieux avec le plat. À accord égal, préfère les bouteilles à boire en priorité (passées, à boire cette année, à leur apogée) et n'ouvre pas une bouteille « à garder » sauf si c'est vraiment l'accord parfait. Si aucun vin de la cave ne va vraiment, picks peut être vide et propose quoi acheter.`, [
    { type: 'text', text: `Plat : ${dish}\n${details}\n\nMa cave :\n${inv.text}` },
  ])
  const ids = new Set(inv.wines.map((w) => w.id))
  return { ...out, picks: out.picks.filter((p) => ids.has(p.wine_id)) }
}

const cookSchema = z.object({
  recipes: z.array(z.object({ recipe_id: z.string(), why: z.string() })).describe('0 à 4 recettes DU CARNET qui iraient avec ce vin ; uniquement des id de la liste'),
  ideas: z.array(z.object({ name: z.string(), why: z.string() })).describe('2 ou 3 idées de plats hors carnet'),
})

async function cook(db: SupabaseClient, body: { wine_id?: string }) {
  const { data: w } = await db.from('cellar_wines').select('*').eq('id', body.wine_id ?? '').maybeSingle()
  if (!w) throw new UserError('Vin introuvable.')
  const { data: recipes } = await db.from('recipes').select('id, name, category, tags').eq('household_id', w.household_id).order('name')
  const list = (recipes ?? []).map((r) => `- id=${r.id} | ${r.name} | ${r.category} | ${(r.tags ?? []).join(', ')}`).join('\n')
  const out = await ask(cookSchema, `${SOMMELIER}
On a envie d'ouvrir ce vin : propose quoi cuisiner, d'abord parmi les recettes de son carnet, puis quelques idées en plus.`, [
    { type: 'text', text: `Vin : ${[w.appellation, w.cuvee, w.producer, w.vintage].filter(Boolean).join(' · ')} (${w.color}, ${w.profile ?? ''}, ${(w.grapes ?? []).join(', ')})\n\nCarnet de recettes :\n${list || '(vide)'}` },
  ])
  const ids = new Set((recipes ?? []).map((r) => r.id))
  return { ...out, recipes: out.recipes.filter((r) => ids.has(r.recipe_id)) }
}

// ------------------------------------------------------------------ équilibre

const balanceSchema = z.object({
  summary: z.string().describe('3 ou 4 phrases : ce qui va bien, ce qui manque, en citant des chiffres'),
  gaps: z.array(z.object({ title: z.string(), why: z.string() })).describe('2 à 4 manques concrets'),
  buy: z.array(z.object({ name: z.string(), color: z.enum(COLORS), quantity: z.number().int(), why: z.string() }))
    .describe('3 à 6 achats conseillés : appellations précises, faciles à trouver, budgets variés'),
})

async function balance(db: SupabaseClient) {
  const inv = await inventory(db, true)
  const since = new Date(Date.now() - 365 * 86400000).toISOString()
  const [{ data: moves }, { data: meals }] = await Promise.all([
    db.from('cellar_movements').select('at, reason, rating, dish, cellar_wines(color, appellation, region)').eq('kind', 'out').gte('at', since).order('at', { ascending: false }).limit(200),
    db.from('week_items').select('day, free_text, recipes(name, category)').not('day', 'is', null).gte('day', since.slice(0, 10)).limit(400),
  ])
  const drunk = (moves ?? []).map((m) => {
    const w = m.cellar_wines as unknown as { color: string; appellation: string | null; region: string | null } | null
    return `- ${m.at.slice(0, 10)} ${m.reason} : ${w?.color ?? '?'} ${w?.appellation ?? ''} (${w?.region ?? '?'})${m.dish ? ` avec ${m.dish}` : ''}${m.rating ? ` note ${m.rating}/5` : ''}`
  }).join('\n')
  const eaten = (meals ?? []).map((m) => {
    const r = m.recipes as unknown as { name: string; category: string } | null
    return r ? `${r.name} (${r.category})` : m.free_text
  }).filter(Boolean)
  const month = new Date().toLocaleDateString('fr-FR', { month: 'long' })
  const out = await ask(balanceSchema, `${SOMMELIER}
Analyse l'équilibre de sa cave : couleurs, régions, horizons de garde, ce qu'il boit (sorties des 12 derniers mois) et ce qu'il cuisine (menus). Une bonne petite cave a des vins pour le quotidien, de quoi accompagner ses plats habituels, des bulles pour l'apéritif et les fêtes, un vin doux pour les desserts, quelques bouteilles de garde pour les grandes occasions. Tiens compte de la saison (nous sommes en ${month}). Pas de prix.`, [
    { type: 'text', text: `Ma cave :\n${inv.text}\n\nCe que j'ai bu :\n${drunk || '(rien encore)'}\n\nCe que j'ai cuisiné (menus) :\n${eaten.slice(0, 300).join(' ; ') || '(pas de menus)'}` },
  ], 'medium')
  return out
}

// ------------------------------------------------------------------ invités

const eventSchema = z.object({
  plan: z.array(z.object({
    moment: z.string().describe('Apéritif, Entrée, Plat, Fromages, Dessert…'),
    wine_id: z.string().nullable().describe('id d\'un vin de la cave, ou null s\'il faut l\'acheter'),
    name: z.string().describe('Nom du vin (de la cave ou à acheter)'),
    bottles: z.number().int().describe('Nombre de bouteilles à prévoir'),
    why: z.string(),
  })),
  tip: z.string().nullable().describe('Conseil d\'organisation : quoi mettre au frais, quoi ouvrir à l\'avance'),
})

async function eventPlan(db: SupabaseClient, body: { guests?: number; menu?: string }) {
  const guests = Math.max(1, Math.min(40, Number(body.guests) || 4))
  const menu = body.menu?.trim()
  if (!menu) throw new UserError('Décris le menu.')
  const inv = await inventory(db)
  const out = await ask(eventSchema, `${SOMMELIER}
Prépare le fil des vins d'un repas avec invités, de l'apéritif au dessert, en piochant d'abord dans SA cave (bouteilles à boire en priorité de préférence). Compte environ une bouteille pour 3 personnes par vin servi à table, un peu moins à l'apéritif et au dessert. Si la cave ne suffit pas, indique quoi acheter (wine_id null).`, [
    { type: 'text', text: `${guests} personnes (avec moi). Menu : ${menu}\n\nMa cave :\n${inv.text}` },
  ])
  const ids = new Set(inv.wines.map((w) => w.id))
  return { ...out, plan: out.plan.map((p) => ({ ...p, wine_id: p.wine_id && ids.has(p.wine_id) ? p.wine_id : null })) }
}

// ------------------------------------------------------------------

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return json({ error: 'POST uniquement' }, 405)
  const authHeader = req.headers.get('Authorization') ?? ''
  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: authHeader } },
  })
  const { data: { user } } = await db.auth.getUser(authHeader.replace(/^Bearer\s+/i, ''))
  if (!user) return json({ error: 'Non connecté' }, 401)

  let body: Record<string, unknown>
  try { body = await req.json() } catch { return json({ error: 'Requête invalide' }, 400) }
  try {
    switch (body.action) {
      case 'scan': return json(await scan(body as never))
      case 'pair': return json(await pair(db, body as never))
      case 'cook': return json(await cook(db, body as never))
      case 'balance': return json(await balance(db))
      case 'event': return json(await eventPlan(db, body as never))
      default: return json({ error: 'Action inconnue' }, 400)
    }
  } catch (e) {
    if (e instanceof UserError) return json({ error: e.message }, 422)
    console.error(e)
    return json({ error: 'Le sommelier est indisponible, réessaie dans un instant.' }, 502)
  }
})
