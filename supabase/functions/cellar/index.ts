// Ma Cave : le sommelier. Toutes les requêtes passent par les droits de l'utilisateur connecté (RLS).
// POST { action: 'scan', image: { media_type, data } }            → { wine }   (lecture d'étiquette + fiche enrichie)
// POST { action: 'pair', dish, recipe_id? }                        → { picks, buy, tip }   (quel vin de ma cave avec ce plat)
// POST { action: 'cook', wine_id }                                 → { recipes, ideas }    (que cuisiner avec ce vin)
// POST { action: 'balance' }                                       → { summary, gaps, buy } (équilibre de la cave)
// POST { action: 'event', guests, menu }                           → { plan, missing, tip } (repas avec invités)
// POST { action: 'scan_many', images, kind: 'photo'|'facture' }    → { items }  (plusieurs vins, ou facture)
// POST { action: 'week' }                                          → { plan, tip } (une bouteille par repas de la semaine)
// POST { action: 'to_shopping', items }                            → { added } (vers la liste de courses de Recettes)
// POST { action: 'catalog', images?, text? }                       → { summary, picks } (foire aux vins)
// POST { action: 'prices' }                                        → { updated } (estime le prix des vins qui n'en ont pas)
// POST { action: 'price_web', wine_id }                            → { price_eur, source, note } (prix cherché sur internet)
// POST { action: 'wish_price', wish_id }                          → { last_price, note, url } (prix d'une envie)
// POST { action: 'taste', household_id }                           → { taste, taste_count } (profil de goût)
// POST { action: 'recos', household_id, max_price?, avoid? }       → { picks } (5 vins à découvrir)
// POST { action: 'shop_price', household_id, name, vintage?, price? } → { market, low, verdict, fit… } (en magasin)
// POST { action: 'import', text, source? }                        → { items } (export CSV d'une autre app : PLOC, Vivino…)
import Anthropic from 'npm:@anthropic-ai/sdk@1.10.0'
import { zodOutputFormat } from 'npm:@anthropic-ai/sdk@1.10.0/helpers/zod'
import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2.119.2'
import { z } from 'npm:zod@4.6.7'
import { periodOf, type StoredPeriod } from '../_shared/period.ts'
import { PriceError, searchPrice } from '../_shared/webprice.ts'
import { trackingFetch, withUsage } from '../_shared/usage.ts'

// Modèles modifiables sans redéployer (secrets Supabase) :
// - CELLAR_MODEL : accords, cuisine, équilibre, invités. Haiku 5.5, le moins cher (~0,10 $ / 0,50 $ par million de tokens).
// - CELLAR_SCAN_MODEL : lecture d'étiquette + fenêtre de garde. Haiku 5.5 aussi (claude-sonnet-5-5 si la lecture manque de précision).
const MODEL = Deno.env.get('CELLAR_MODEL') || 'claude-haiku-5-5'
const SCAN_MODEL = Deno.env.get('CELLAR_SCAN_MODEL') || 'claude-haiku-5-5'
// - CELLAR_WEB_MODEL : recherche du prix sur internet (voir _shared/webprice.ts).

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

// Quota (secrets CELLAR_DAILY_LIMIT / CELLAR_DAILY_WEB_LIMIT) : absent en production, actif sur la version de test.
const DAILY_LIMIT = Number(Deno.env.get('CELLAR_DAILY_LIMIT') || 0)
const DAILY_WEB_LIMIT = Number(Deno.env.get('CELLAR_DAILY_WEB_LIMIT') || 0)
const WEB_ACTIONS = new Set(['price_web', 'wish_price', 'shop_price'])

const anthropic = new Anthropic({ apiKey: Deno.env.get('ANTHROPIC_API_KEY'), fetch: trackingFetch })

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
  price_eur: z.number().nullable().describe('Prix d\'une bouteille en euros : prix unitaire TTC s\'il est écrit (facture), sinon ton estimation du prix caviste en France aujourd\'hui ; null si vraiment impossible'),
  estimated: z.array(z.string()).describe('Noms des champs NON lus sur l\'étiquette mais déduits (ex. ["grapes","drink_from","peak_from","peak_until","drink_until","serving_temp","decant_minutes","profile","price_eur"])'),
})

type Img = { media_type?: string; data?: string }

/** Photos reçues (1 à maxN) → blocs image pour Claude. */
function imageBlocks(body: { image?: Img; images?: Img[] }, maxN: number): Anthropic.ImageBlockParam[] {
  const list = (Array.isArray(body.images) && body.images.length ? body.images : body.image ? [body.image] : []).slice(0, maxN)
  if (!list.length) throw new UserError('Photo manquante.')
  return list.map((im) => {
    if (!im?.data || !IMAGE_TYPES.includes(im.media_type as typeof IMAGE_TYPES[number])) throw new UserError('Format de photo non pris en charge.')
    if (im.data.length > 7_000_000) throw new UserError('Photo trop lourde.')
    return { type: 'image', source: { type: 'base64', media_type: im.media_type as typeof IMAGE_TYPES[number], data: im.data } }
  })
}

const READ_RULES = (year: number) => `- Recopie fidèlement ce qui est écrit (domaine, cuvée, appellation, millésime, degré, contenance). Ce qui est illisible reste null plutôt qu'inventé.
- Complète avec tes connaissances ce qui n'est pas écrit : région, cépages typiques, fenêtre de garde (années, en tenant compte du millésime et du style ; nous sommes en ${year}), température de service, aération, style, 3 accords. Liste ces champs dans « estimated ».
- Prix (price_eur) : le prix unitaire payé s'il est écrit (facture) ; sinon estime le prix d'une bouteille chez un caviste en France aujourd'hui, selon le domaine, l'appellation, la cuvée et le millésime, et ajoute « price_eur » à « estimated ».`

async function scan(body: { image?: Img; images?: Img[] }) {
  const blocks = imageBlocks(body, 2)
  const year = new Date().getFullYear()
  const wine = await ask(wineSchema, `${SOMMELIER}
Tu lis l'étiquette d'une bouteille en photo et tu remplis sa fiche de cave. S'il y a deux photos, la seconde est la contre-étiquette de la même bouteille : sers-t'en pour les cépages, le degré, la contenance et les conseils du domaine.
${READ_RULES(year)}
- Si la photo n'est pas une étiquette de vin, readable = false.`, [
    ...blocks,
    { type: 'text', text: blocks.length > 1 ? 'Fiche de ce vin (étiquette puis contre-étiquette).' : 'Fiche de ce vin.' },
  ], 'medium', SCAN_MODEL)
  if (!wine.readable) throw new UserError('Je ne lis pas d\'étiquette de vin sur cette photo. Rapproche-toi et évite les reflets.')
  return { wine }
}

const manySchema = z.object({
  items: z.array(wineSchema.omit({ readable: true }).extend({
    quantity: z.number().int().describe('Nombre de bouteilles de ce vin (visibles sur la photo, ou indiquées sur la facture)'),
  })).describe('Un élément par vin différent ; vide si aucun vin lisible'),
})

/** Plusieurs vins sur une photo (rang de casier, carton) ou une facture / un bon de commande. */
async function scanMany(body: { image?: Img; images?: Img[]; kind?: string }) {
  const blocks = imageBlocks(body, 4)
  const year = new Date().getFullYear()
  const invoice = body.kind === 'facture'
  const out = await ask(manySchema, `${SOMMELIER}
${invoice
    ? 'Tu lis une facture, un ticket ou un bon de commande de vins (une ou plusieurs pages) et tu crées une fiche par vin acheté, avec la quantité achetée. Ignore les articles qui ne sont pas du vin.'
    : 'Tu lis une photo montrant plusieurs bouteilles (étiquettes visibles) et tu crées une fiche par vin différent, avec le nombre de bouteilles identiques visibles.'}
${READ_RULES(year)}`, [
    ...blocks,
    { type: 'text', text: invoice ? 'Vins de cette facture.' : 'Vins sur cette photo.' },
  ], 'medium', SCAN_MODEL)
  const items = out.items.filter((i) => i.appellation || i.producer || i.cuvee).map((i) => ({ ...i, quantity: Math.max(1, Math.min(48, i.quantity || 1)) }))
  if (!items.length) throw new UserError(invoice ? 'Je ne trouve pas de vin sur cette facture.' : 'Je ne lis aucune étiquette sur cette photo.')
  return { items }
}

// ------------------------------------------------------------------ import depuis une autre app (PLOC, Vivino, CellarTracker, Excel…)

/** Un morceau d'export (CSV, texte, JSON) : ligne d'en-tête + quelques dizaines de lignes → une fiche par vin encore en cave. */
async function importRows(body: { text?: string; source?: string }) {
  const text = (body.text ?? '').slice(0, 60000)
  if (!text.trim()) throw new UserError('Fichier vide.')
  const year = new Date().getFullYear()
  const out = await ask(manySchema, `${SOMMELIER}
Tu reçois un morceau d'export d'une autre application de cave${body.source ? ` (${body.source})` : ''} : tableau CSV ou texte, avec sa ligne d'en-tête. Les colonnes peuvent être en français ou en anglais (vin, domaine/producteur, appellation, cuvée, millésime/vintage, couleur, quantité/stock/bouteilles, prix/price, apogée, emplacement, notes…).
- Crée une fiche par vin, avec « quantity » = nombre de bouteilles encore en cave. Ignore les lignes de bouteilles bues, sorties ou à 0 en stock, et les lignes qui ne sont pas des vins. Si une même bouteille apparaît sur plusieurs lignes (une ligne par bouteille), regroupe-les en additionnant.
- Les colonnes de l'export priment : recopie domaine, cuvée, appellation, millésime, contenance, garde/apogée, prix d'achat (price_eur, prix d'une bouteille) et notes tels quels. Ne mets pas ces champs dans « estimated ».
- Complète avec tes connaissances ce que l'export ne donne pas : région, couleur, cépages typiques, fenêtre de garde (nous sommes en ${year}), température de service, aération, style, 3 accords. Liste ces champs dans « estimated ».
- Sans prix dans l'export, estime le prix d'une bouteille chez un caviste en France aujourd'hui et ajoute « price_eur » à « estimated ».`, [
    { type: 'text', text: `Export :\n${text}` },
  ], 'low', SCAN_MODEL)
  const items = out.items.filter((i) => i.appellation || i.producer || i.cuvee).map((i) => ({ ...i, quantity: Math.max(1, Math.min(240, i.quantity || 1)) }))
  return { items }
}

// ------------------------------------------------------------------ prix des vins déjà en cave

const pricesSchema = z.object({
  prices: z.array(z.object({
    id: z.string().describe('Identifiant du vin, recopié tel quel'),
    price_eur: z.number().nullable().describe('Prix estimé d\'une bouteille en euros ; null si impossible'),
  })),
})

/** Estime le prix des vins qui n'en ont pas encore (fiches créées avant l'ajout des prix, ou par une autre voie). */
async function estimatePrices(db: SupabaseClient) {
  const { data, error } = await db.from('cellar_wines')
    .select('id, producer, cuvee, appellation, region, country, color, vintage, volume_cl, estimated')
    .is('price_eur', null).limit(60)
  if (error) throw error
  const wines = data as { id: string; producer: string | null; cuvee: string | null; appellation: string | null; region: string | null
    country: string; color: string; vintage: number | null; volume_cl: number; estimated: string[] }[]
  if (!wines.length) return { updated: 0 }
  const lines = wines.map((w) => `${w.id} | ${[w.producer, w.appellation, w.cuvee].filter(Boolean).join(' · ')} | ${w.color} | ${w.vintage ?? 'non millésimé'} | ${w.region ?? w.country} | ${w.volume_cl} cl`)
  const { prices } = await ask(pricesSchema, `${SOMMELIER}
Pour chaque vin, estime le prix d'une bouteille (de la contenance indiquée) chez un caviste en France aujourd'hui, en euros, selon le domaine, l'appellation, la cuvée et le millésime. Réponds pour chaque identifiant.`, [
    { type: 'text', text: `Vins (identifiant | vin | couleur | millésime | région | contenance) :\n${lines.join('\n')}` },
  ])
  const byId = new Map(wines.map((w) => [w.id, w]))
  let updated = 0
  for (const p of prices) {
    const w = byId.get(p.id)
    if (!w || p.price_eur == null || !(p.price_eur >= 0)) continue
    const { error: e } = await db.from('cellar_wines')
      .update({ price_eur: Math.round(p.price_eur * 100) / 100, estimated: [...new Set([...w.estimated, 'price_eur'])] }).eq('id', w.id)
    if (!e) updated++
  }
  return { updated }
}

// ------------------------------------------------------------------ prix trouvé sur internet

/** Nom de recherche d'un vin de la cave. */
const searchName = (w: { producer: string | null; appellation: string | null; cuvee: string | null; color: string }) =>
  `${[w.producer, w.appellation, w.cuvee].filter(Boolean).join(' · ')}, ${w.color}`

/** Prix d'un vin de la cave cherché sur internet, enregistré sur sa fiche. */
async function webPrice(db: SupabaseClient, body: { wine_id?: string }) {
  if (!body.wine_id) throw new UserError('Vin manquant.')
  const { data: w, error } = await db.from('cellar_wines')
    .select('id, producer, cuvee, appellation, color, vintage, volume_cl, estimated').eq('id', body.wine_id).maybeSingle()
  if (error) throw error
  if (!w) throw new UserError('Vin introuvable.')
  const r = await searchPrice(anthropic, searchName(w), w.vintage, w.volume_cl)
  if (r.price_eur == null) return { price_eur: null, source: null, note: r.note ?? 'Je n\'ai pas trouvé ce vin en vente en ligne.' }
  const { error: e } = await db.from('cellar_wines')
    .update({ price_eur: r.price_eur, estimated: (w.estimated as string[]).filter((k) => k !== 'price_eur') }).eq('id', w.id)
  if (e) throw e
  return { price_eur: r.price_eur, source: r.source, note: r.note }
}

/** Prix d'un vin de la liste d'envies (vérification à la demande ; les alertes hebdomadaires passent par cellar-reminders). */
async function wishPrice(db: SupabaseClient, body: { wish_id?: string }) {
  if (!body.wish_id) throw new UserError('Envie manquante.')
  const { data: w, error } = await db.from('cellar_wishlist')
    .select('id, name, why, source, cellar_wines(producer, appellation, cuvee, color, vintage, volume_cl)').eq('id', body.wish_id).maybeSingle()
  if (error) throw error
  if (!w) throw new UserError('Envie introuvable.')
  const wine = w.cellar_wines as unknown as { producer: string | null; appellation: string | null; cuvee: string | null; color: string; vintage: number | null; volume_cl: number } | null
  const r = wine
    ? await searchPrice(anthropic, searchName(wine), wine.vintage, wine.volume_cl)
    : await searchPrice(anthropic, `${w.name}${w.source === 'racheter' && w.why ? ` (${w.why})` : ''}`, null)
  const price = r.low_eur ?? r.price_eur
  const { error: e } = await db.from('cellar_wishlist').update({
    last_price: price, last_price_at: new Date().toISOString(), last_price_note: r.note, last_price_url: r.source,
  }).eq('id', w.id)
  if (e) throw e
  return { last_price: price, note: r.note ?? (price == null ? 'Je n\'ai pas trouvé ce vin en vente en ligne.' : null), url: r.source }
}

// ------------------------------------------------------------------ profil de goût, recommandations, en magasin

const tasteSchema = z.object({
  portrait: z.string().describe('Portrait de ses goûts en 3 ou 4 phrases, en le tutoyant, concret (styles, régions, cépages, ce qui le fait vibrer)'),
  likes: z.array(z.string()).describe('3 à 5 styles qu\'il aime, très courts (ex. « Blancs tendus et minéraux », « Syrah du Rhône nord »)'),
  dislikes: z.array(z.string()).describe('0 à 3 styles qu\'il aime moins, très courts'),
  radar: z.object({
    fruit: z.number().describe('0 à 5'), mineralite: z.number().describe('0 à 5'), boise: z.number().describe('0 à 5'),
    puissance: z.number().describe('0 à 5'), acidite: z.number().describe('0 à 5'), evolution: z.number().describe('goût pour les vins évolués / tertiaires, 0 à 5'),
  }).describe('Intensité de ses préférences, déduite des vins aimés (et pas de ce qu\'il a simplement en cave)'),
  aromas: z.array(z.string()).describe('Jusqu\'à 6 arômes qu\'il apprécie, en minuscules'),
})
type Taste = z.infer<typeof tasteSchema>

/** Dégustations (cave + goûté ailleurs), une ligne par dégustation, pour le profil. */
async function tastings(db: SupabaseClient) {
  const [{ data: moves }, { data: elsewhere }] = await Promise.all([
    db.from('cellar_movements').select('at, rating, score, favorite, rebuy, comment, aromas, structure, dish, cellar_wines(producer, appellation, cuvee, color, vintage, region, grapes, profile)')
      .eq('kind', 'out').eq('reason', 'bue').order('at', { ascending: false }).limit(150),
    db.from('cellar_wishlist').select('name, color, rating, comment, created_at').eq('source', 'ailleurs').not('rating', 'is', null).limit(60),
  ])
  const lines: string[] = []
  for (const m of moves ?? []) {
    if (!m.rating && !m.score && !m.favorite && !m.rebuy && !m.comment && !(m.aromas as string[]).length) continue
    const w = m.cellar_wines as unknown as { producer: string | null; appellation: string | null; cuvee: string | null; color: string; vintage: number | null; region: string | null; grapes: string[]; profile: string | null } | null
    if (!w) continue
    const s = m.structure as Record<string, number> | null
    lines.push(`- ${w.color} | ${[w.appellation, w.cuvee, w.producer].filter(Boolean).join(' · ')} ${w.vintage ?? 'NM'} | ${w.region ?? '?'} | ${w.grapes.join(', ')} | ${w.profile ?? ''}`
      + `${m.rating ? ` | ${m.rating}/5` : ''}${m.score ? ` | ${m.score}/100` : ''}${m.favorite ? ' | COUP DE CŒUR' : ''}${m.rebuy ? ' | à racheter' : ''}`
      + `${(m.aromas as string[]).length ? ` | arômes : ${(m.aromas as string[]).join(', ')}` : ''}${s ? ` | bouche : ${Object.entries(s).map(([k, v]) => `${k} ${v}/5`).join(', ')}` : ''}`
      + `${m.dish ? ` | avec ${m.dish}` : ''}${m.comment ? ` | « ${m.comment} »` : ''}`)
  }
  for (const x of elsewhere ?? []) lines.push(`- ${x.color ?? '?'} | ${x.name} | goûté ailleurs | ${x.rating}/5${x.comment ? ` | « ${x.comment} »` : ''}`)
  return lines
}

async function tasteProfile(db: SupabaseClient, body: { household_id?: string }) {
  if (!body.household_id) throw new UserError('Foyer manquant.')
  const lines = await tastings(db)
  if (lines.length < 3) throw new UserError('Note au moins 3 bouteilles (étoiles, coup de cœur ou fiche de dégustation) pour que je dresse ton profil.')
  const taste = await ask(tasteSchema, `${SOMMELIER}
À partir de ses dégustations notées, dresse son profil de goût. Les vins bien notés, coups de cœur et « à racheter » montrent ce qu'il aime ; les notes basses ce qu'il aime moins. Appuie-toi sur des faits (appellations, cépages, styles, arômes notés), sans flatterie. Avec peu de dégustations, reste prudent.`, [
    { type: 'text', text: `Mes dégustations (${lines.length}) :\n${lines.join('\n')}` },
  ], 'medium')
  const { error } = await db.from('cellar_prefs').upsert({
    household_id: body.household_id, taste, taste_at: new Date().toISOString(), taste_count: lines.length, updated_at: new Date().toISOString(),
  })
  if (error) throw error
  return { taste, taste_count: lines.length }
}

const recoSchema = z.object({
  picks: z.array(z.object({
    name: z.string().describe('Appellation et cuvée, ex. « Saint-Joseph Offerus »'),
    producer: z.string().nullable(),
    color: z.enum(COLORS),
    region: z.string().nullable(),
    price_eur: z.number().describe('Prix indicatif d\'une bouteille chez un caviste en France'),
    why: z.string().describe('Pourquoi ça devrait lui plaire, en une phrase qui cite ses goûts'),
  })).describe('Exactement 5 vins'),
})

async function recommend(db: SupabaseClient, body: { household_id?: string; max_price?: number | null; avoid?: string[] }) {
  if (!body.household_id) throw new UserError('Foyer manquant.')
  const { data: prefs } = await db.from('cellar_prefs').select('taste').eq('household_id', body.household_id).maybeSingle()
  const taste = prefs?.taste as Taste | null
  if (!taste) throw new UserError('Calcule d\'abord ton profil de goût.')
  const [inv, { data: wishes }] = await Promise.all([inventory(db, true), db.from('cellar_wishlist').select('name').eq('done', false).limit(80)])
  const maxPrice = body.max_price && body.max_price > 0 ? Math.round(body.max_price) : null
  const out = await ask(recoSchema, `${SOMMELIER}
Propose 5 vins à découvrir qui devraient lui plaire d'après son profil de goût : des vins qu'il n'a pas déjà en cave ni dans sa liste d'envies, faciles à trouver chez un caviste en France, variés (pas 5 fois la même appellation), avec au moins une découverte hors de ses habitudes mais cohérente avec ses goûts.${maxPrice ? ` Prix d'une bouteille : ${maxPrice} € au plus.` : ''}`, [
    { type: 'text', text: `Mon profil :\n${JSON.stringify(taste)}\n\nMa cave :\n${inv.text}\n\nMa liste d'envies : ${(wishes ?? []).map((w) => w.name).join(' ; ') || '(vide)'}\n\nDéjà proposés, à éviter : ${(body.avoid ?? []).slice(0, 30).join(' ; ') || '(rien)'}` },
  ], 'medium')
  const picks = out.picks.slice(0, 5)
  const { error } = await db.from('cellar_prefs').upsert({ household_id: body.household_id, recos: picks, recos_at: new Date().toISOString(), updated_at: new Date().toISOString() })
  if (error) throw error
  return { picks }
}

const fitSchema = z.object({
  match: z.enum(['oui', 'peut-être', 'non']).describe('Ce vin devrait-il lui plaire ?'),
  why: z.string().describe('Une phrase courte qui cite son profil'),
})

/** En magasin : prix affiché comparé aux prix en ligne, et « pour toi » d'après le profil de goût. */
async function shopPrice(db: SupabaseClient, body: { household_id?: string; name?: string; vintage?: number | null; volume_cl?: number; price?: number | null; description?: string }) {
  if (!body.name) throw new UserError('Vin manquant.')
  const { data: prefs } = body.household_id
    ? await db.from('cellar_prefs').select('taste').eq('household_id', body.household_id).maybeSingle()
    : { data: null }
  const taste = prefs?.taste as Taste | null
  const [web, fit] = await Promise.all([
    searchPrice(anthropic, body.name, body.vintage ?? null, body.volume_cl ?? 75).catch((e) => (e instanceof PriceError ? null : Promise.reject(e))),
    taste
      ? ask(fitSchema, `${SOMMELIER}\nDis-lui si ce vin devrait lui plaire, d'après son profil de goût.`, [
        { type: 'text', text: `Mon profil :\n${JSON.stringify(taste)}\n\nLe vin : ${body.name} ${body.vintage ?? ''}\n${body.description ?? ''}` },
      ])
      : Promise.resolve(null),
  ])
  const market = web?.price_eur ?? null
  const price = body.price && body.price > 0 ? body.price : null
  const ratio = price && market ? price / market : null
  const verdict = ratio == null ? null : ratio <= 0.9 ? 'bon' : ratio <= 1.1 ? 'correct' : 'cher'
  return { market, low: web?.low_eur ?? null, note: web?.note ?? null, source: web?.source ?? null, verdict, ratio, fit }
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

/** Accords déjà goûtés et notés 4 ou 5 : ils comptent plus que la théorie. */
async function validatedPairings(db: SupabaseClient) {
  const { data } = await db.from('cellar_movements').select('dish, rating, cellar_wines(appellation, cuvee, producer, color, vintage)')
    .eq('kind', 'out').gte('rating', 4).not('dish', 'is', null).order('at', { ascending: false }).limit(40)
  return (data ?? []).map((m) => {
    const w = m.cellar_wines as unknown as { appellation: string | null; cuvee: string | null; producer: string | null; color: string } | null
    return w ? `- ${m.dish} + ${[w.appellation, w.cuvee, w.producer].filter(Boolean).join(' ')} (${w.color}) : ${m.rating}/5` : ''
  }).filter(Boolean).join('\n') || '(aucun pour l\'instant)'
}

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
  const [inv, validated] = await Promise.all([inventory(db), validatedPairings(db)])
  const out = await ask(pairSchema, `${SOMMELIER}
Choisis dans SA cave les bouteilles qui vont le mieux avec le plat. À accord égal, préfère les bouteilles à boire en priorité (passées, à boire cette année, à leur apogée) et n'ouvre pas une bouteille « à garder » sauf si c'est vraiment l'accord parfait. Si un de SES accords validés (déjà goûtés et bien notés) correspond au plat et que ce vin ou un vin proche est en cave, privilégie-le et dis-le. Si aucun vin de la cave ne va vraiment, picks peut être vide et propose quoi acheter.`, [
    { type: 'text', text: `Plat : ${dish}\n${details}\n\nMa cave :\n${inv.text}\n\nMes accords validés :\n${validated}` },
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

// ------------------------------------------------------------------ semaine

const parisToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Paris' })

const weekSchema = z.object({
  plan: z.array(z.object({
    week_item_id: z.string(),
    wine_id: z.string().nullable().describe('id d\'un vin de la cave, ou null si le repas ne mérite pas d\'ouvrir une bouteille ou si rien ne va'),
    why: z.string(),
  })).describe('Un élément par repas de la liste'),
  tip: z.string().nullable().describe('Une phrase : ce qu\'il faut remonter de la cave ou acheter pour la semaine'),
})

/** Une bouteille par repas de la semaine qui le mérite, en piochant dans la cave sans dépasser le stock. */
async function weekPlan(db: SupabaseClient) {
  const from = parisToday()
  const to = addDaysISO(from, 6)
  const { data: rows } = await db.from('week_items').select('id, day, meal, free_text, recipes(name, category)')
    .gte('day', from).lte('day', to).order('day')
  const meals = (rows ?? []).map((r) => {
    const rec = r.recipes as unknown as { name: string; category: string } | null
    return { id: r.id as string, day: r.day as string, meal: r.meal as string, label: rec ? `${rec.name} (${rec.category})` : (r.free_text as string | null) ?? '' }
  }).filter((m) => m.label && !/^(restes?|resto|absent)/i.test(m.label))
  if (!meals.length) throw new UserError('Aucun repas prévu cette semaine dans Recettes.')
  const [inv, validated] = await Promise.all([inventory(db), validatedPairings(db)])
  const out = await ask(weekSchema, `${SOMMELIER}
Voici les repas de sa semaine et sa cave. Pour chaque repas, propose une bouteille de SA cave si le repas s'y prête (un plat du quotidien simple peut rester sans vin ; un repas du week-end ou un plat qui appelle le vin, oui). N'utilise pas plus de bouteilles d'un vin qu'il n'en reste, préfère les bouteilles à boire en priorité, varie les couleurs, et tiens compte de ses accords validés.`, [
    { type: 'text', text: `Repas :\n${meals.map((m) => `- week_item_id=${m.id} | ${m.day} ${m.meal} | ${m.label}`).join('\n')}\n\nMa cave :\n${inv.text}\n\nMes accords validés :\n${validated}` },
  ])
  // Garde-fous : id connus, stock respecté
  const left = new Map(inv.wines.map((w) => [w.id, w.free]))
  const byMeal = new Map(meals.map((m) => [m.id, m]))
  const plan = out.plan.filter((p) => byMeal.has(p.week_item_id)).map((p) => {
    let wine_id = p.wine_id && (left.get(p.wine_id) ?? 0) > 0 ? p.wine_id : null
    if (wine_id) left.set(wine_id, left.get(wine_id)! - 1)
    else if (p.wine_id) wine_id = null
    const m = byMeal.get(p.week_item_id)!
    return { ...p, wine_id, day: m.day, meal: m.meal, dish: m.label.replace(/ \([^)]*\)$/, '') }
  })
  return { plan, tip: out.tip }
}

function addDaysISO(iso: string, n: number) {
  const d = new Date(`${iso}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

// ------------------------------------------------------------------ vers la liste de courses de Recettes

async function toShopping(db: SupabaseClient, userId: string, body: { items?: unknown }) {
  const labels = (Array.isArray(body.items) ? body.items : []).map((s) => String(s).trim()).filter(Boolean).slice(0, 30)
  if (!labels.length) throw new UserError('Rien à ajouter.')
  const { data: m } = await db.from('household_members').select('household_id, households(week_start_dow)').eq('user_id', userId).order('joined_at').limit(1).maybeSingle()
  if (!m) throw new UserError('Foyer introuvable.')
  const householdId = m.household_id as string
  const [{ data: periods }, { data: aisles }] = await Promise.all([
    db.from('periods').select('start, days').eq('household_id', householdId),
    db.from('aisles').select('id, name').eq('household_id', householdId),
  ])
  const dow = (m.households as unknown as { week_start_dow: number } | null)?.week_start_dow ?? 1
  const week = periodOf(parisToday(), dow, (periods ?? []) as StoredPeriod[]).start
  const aisle = (aisles ?? []).find((a) => /boisson/i.test(a.name))?.id ?? (aisles ?? []).find((a) => a.name === 'Autre')?.id ?? null
  const { error } = await db.from('shopping_items').insert(labels.map((label) => ({
    household_id: householdId, week_start: week, origin: 'manual', label: `🍷 ${label}`, aisle_id: aisle,
  })))
  if (error) throw error
  return { added: labels.length }
}

// ------------------------------------------------------------------ foire aux vins

const catalogSchema = z.object({
  summary: z.string().describe('2 phrases : ce que ce catalogue peut apporter à sa cave'),
  picks: z.array(z.object({
    name: z.string().describe('Nom du vin tel qu\'au catalogue (appellation, domaine, millésime)'),
    color: z.enum(COLORS),
    quantity: z.number().int().describe('Bouteilles conseillées'),
    priority: z.number().int().describe('1 = indispensable, 2 = bonne idée, 3 = si l\'occasion se présente'),
    why: z.string().describe('Quel manque de la cave il comble, ou pourquoi c\'est une bonne affaire de garde'),
  })).describe('5 à 10 vins DU CATALOGUE seulement'),
})

/** Foire aux vins : dans un catalogue (photos de pages ou texte), les vins qui comblent les manques de la cave. */
async function catalog(db: SupabaseClient, body: { image?: Img; images?: Img[]; text?: string }) {
  const text = typeof body.text === 'string' ? body.text.trim().slice(0, 20000) : ''
  const blocks = body.image || (Array.isArray(body.images) && body.images.length) ? imageBlocks(body, 4) : []
  if (!blocks.length && !text) throw new UserError('Prends en photo les pages du catalogue, ou colle la liste des vins.')
  const inv = await inventory(db, true)
  const since = new Date(Date.now() - 365 * 86400000).toISOString()
  const { data: moves } = await db.from('cellar_movements').select('rating, cellar_wines(color, appellation)').eq('kind', 'out').eq('reason', 'bue').gte('at', since).limit(200)
  const drunk = (moves ?? []).map((m) => {
    const w = m.cellar_wines as unknown as { color: string; appellation: string | null } | null
    return w ? `${w.color} ${w.appellation ?? ''}${m.rating ? ` (${m.rating}/5)` : ''}` : ''
  }).filter(Boolean).join(' ; ')
  const year = new Date().getFullYear()
  return await ask(catalogSchema, `${SOMMELIER}
C'est la foire aux vins. Dans le catalogue fourni, choisis les vins qui équilibreraient le mieux SA cave (couleurs, régions, vins de garde vs à boire, bulles et vins doux pour les fêtes) en tenant compte de ce qu'il boit et de ses goûts. Nous sommes en ${year}. Ne propose que des vins présents dans le catalogue. Pas de prix.`, [
    ...blocks,
    { type: 'text', text: `${text ? `Catalogue :\n${text}\n\n` : ''}Ma cave :\n${inv.text}\n\nCe que j'ai bu cette année : ${drunk || '(rien encore)'}` },
  ], 'medium')
}

// ------------------------------------------------------------------

Deno.serve((req) => withUsage((usage) => handle(req, usage)))

async function handle(req: Request, usage: { action: string; userId: string | null }): Promise<Response> {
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
  usage.userId = user.id
  usage.action = String(body.action ?? '?')
  // Quota quotidien : seulement sur les projets qui le demandent (version de test, clé API payée par quelqu'un d'autre)
  if (DAILY_LIMIT) {
    const web = WEB_ACTIONS.has(String(body.action))
    const { data: used, error: ue } = await db.rpc('cellar_use', { p_web: web })
    const row = (Array.isArray(used) ? used[0] : used) as { calls: number; web: number } | null
    if (ue) console.error('quota', ue)
    else if (row && (row.calls > DAILY_LIMIT || (web && DAILY_WEB_LIMIT && row.web > DAILY_WEB_LIMIT))) {
      return json({ error: web
        ? `Limite du jour atteinte : ${DAILY_WEB_LIMIT} recherches de prix par jour dans cette version de test. Réessaie demain.`
        : `Limite du jour atteinte : ${DAILY_LIMIT} demandes au sommelier par jour dans cette version de test. Réessaie demain.` }, 429)
    }
  }
  try {
    switch (body.action) {
      case 'scan': return json(await scan(body as never))
      case 'pair': return json(await pair(db, body as never))
      case 'cook': return json(await cook(db, body as never))
      case 'balance': return json(await balance(db))
      case 'event': return json(await eventPlan(db, body as never))
      case 'scan_many': return json(await scanMany(body as never))
      case 'week': return json(await weekPlan(db))
      case 'to_shopping': return json(await toShopping(db, user.id, body as never))
      case 'catalog': return json(await catalog(db, body as never))
      case 'prices': return json(await estimatePrices(db))
      case 'price_web': return json(await webPrice(db, body as never))
      case 'import': return json(await importRows(body as never))
      case 'wish_price': return json(await wishPrice(db, body as never))
      case 'taste': return json(await tasteProfile(db, body as never))
      case 'recos': return json(await recommend(db, body as never))
      case 'shop_price': return json(await shopPrice(db, body as never))
      default: return json({ error: 'Action inconnue' }, 400)
    }
  } catch (e) {
    if (e instanceof UserError || e instanceof PriceError) return json({ error: e.message }, 422)
    console.error(e)
    return json({ error: 'Le sommelier est indisponible, réessaie dans un instant.' }, 502)
  }
}
