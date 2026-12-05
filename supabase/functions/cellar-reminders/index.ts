// Ma Cave : notifications.
// - Appel planifié (en-tête x-reminder-key), { slot: 'matin' } : « Alors, ce vin d'hier soir ? » + le 1er du mois, les vins à boire vite.
// - Appel planifié, { slot: 'soir' } : rappel de service pour la bouteille prévue ce soir (au frais, à ouvrir à l'avance).
// - Appel planifié, { slot: 'prix' } (le lundi) : prix des envies qui ont un prix cible ; notification s'il passe dessous.
// - Appel d'un utilisateur connecté, { test: true } : notification de test sur ses téléphones (app Ma Cave).
import { createClient } from 'npm:@supabase/supabase-js@2.119.2'
import Anthropic from 'npm:@anthropic-ai/sdk@1.10.0'
import webpush from 'npm:web-push@3.6.7'
import { searchPrice } from '../_shared/webprice.ts'

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } })

type Sub = { endpoint: string; p256dh: string; auth: string; household_id: string }
type Payload = { title: string; body: string; url: string }
type Wine = {
  id: string; producer: string | null; cuvee: string | null; appellation: string | null; vintage: number | null; color: string
  serving_temp: string | null; decant_minutes: number | null; drink_until: number | null; peak_until: number | null
}

const title = (w: Wine) => `${[w.appellation, w.cuvee].filter(Boolean).join(' ') || w.producer || 'ton vin'}${w.vintage ? ` ${w.vintage}` : ''}`
const parisDay = (offset = 0) => {
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/Paris' })
  const d = new Date(`${today}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + offset)
  return d.toISOString().slice(0, 10)
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return json({ error: 'POST uniquement' }, 405)
  webpush.setVapidDetails(Deno.env.get('VAPID_SUBJECT')!, Deno.env.get('VAPID_PUBLIC_KEY')!, Deno.env.get('VAPID_PRIVATE_KEY')!)
  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!)
  let body: { slot?: string; test?: boolean } = {}
  try { body = await req.json() } catch { /* corps vide */ }

  const fromCron = !!Deno.env.get('REMINDER_KEY') && req.headers.get('x-reminder-key') === Deno.env.get('REMINDER_KEY')
  let subs: Sub[]
  let payloadsFor: (householdId: string) => Promise<Payload[]>

  if (fromCron) {
    const { data, error } = await admin.from('push_subscriptions').select('endpoint, p256dh, auth, household_id').eq('app', 'cave')
    if (error) return json({ error: error.message }, 500)
    subs = data as Sub[]
    if (body.slot === 'prix') {
      const anthropic = new Anthropic({ apiKey: Deno.env.get('ANTHROPIC_API_KEY') })
      payloadsFor = (h) => priceAlerts(admin, anthropic, h)
    } else if (body.slot === 'matin') {
      payloadsFor = async (h) => {
        const out: Payload[] = []
        // Bouteilles bues depuis l'envoi d'hier matin
        const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString()
        const { data: moves } = await admin.from('cellar_movements').select('id, at, rating, favorite, cellar_wines(*)')
          .eq('household_id', h).eq('kind', 'out').eq('reason', 'bue').gte('at', since)
        const unrated = (moves ?? []).filter((m) => !m.rating && !m.favorite)
        if (unrated.length) {
          const w = unrated[0].cellar_wines as unknown as Wine
          out.push({ title: `🍷 Alors, ce ${title(w)} ?`, body: 'Note-le en deux secondes, pour t\'en souvenir et savoir s\'il faut le racheter.', url: '#/accueil' })
        }
        if (parisDay(0).endsWith('-01')) {
          const year = Number(parisDay(0).slice(0, 4))
          const { data: wines } = await admin.from('cellar_wines').select('id, producer, cuvee, appellation, vintage, color, serving_temp, decant_minutes, drink_until, peak_until, cellar_bottles(id)').eq('household_id', h)
          const urgent = ((wines ?? []) as (Wine & { cellar_bottles: unknown[] })[])
            .filter((w) => w.cellar_bottles.length && (w.drink_until ?? w.peak_until ?? 9999) <= year)
          if (urgent.length) {
            out.push({
              title: `⏳ ${urgent.length} vin${urgent.length > 1 ? 's' : ''} à boire ce mois-ci`,
              body: urgent.slice(0, 3).map(title).join(', ') + (urgent.length > 3 ? '…' : ''),
              url: '#/explorer/garde',
            })
          }
        }
        return out
      }
    } else {
      payloadsFor = async (h) => {
        const { data: plans } = await admin.from('cellar_plans').select('meal, dish, cellar_wines(*)').eq('household_id', h).eq('day', parisDay(0)).eq('meal', 'soir')
        return (plans ?? []).filter((p) => p.cellar_wines).map((p) => {
          const w = p.cellar_wines as unknown as Wine
          const forDish = p.dish ? ` pour ${p.dish}` : ''
          const moment = 'ce soir'
          if (['blanc', 'bulles', 'rosé', 'doux'].includes(w.color)) {
            return { title: `❄️ Mets ${title(w)} au frais`, body: `Prévu ${moment}${forDish}.${w.serving_temp ? ` Service : ${w.serving_temp}.` : ''}`, url: `#/vin/${w.id}` }
          }
          return {
            title: `🍷 ${title(w)} ${moment}`,
            body: `${w.decant_minutes ? `Ouvre-le ${w.decant_minutes} min avant le repas` : 'Sors-le de la cave un peu avant le repas'}${forDish}.${w.serving_temp ? ` Service : ${w.serving_temp}.` : ''}`,
            url: `#/vin/${w.id}`,
          }
        })
      }
    }
  } else {
    const token = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '')
    const { data: { user } } = await admin.auth.getUser(token)
    if (!user) return json({ error: 'Non connecté' }, 401)
    const { data, error } = await admin.from('push_subscriptions').select('endpoint, p256dh, auth, household_id').eq('user_id', user.id).eq('app', 'cave')
    if (error) return json({ error: error.message }, 500)
    subs = data as Sub[]
    if (!subs.length) return json({ error: 'Aucun téléphone abonné : active d\'abord les notifications.' }, 404)
    payloadsFor = () => Promise.resolve([{ title: '🍷 Notifications activées', body: 'Je te rappellerai de noter tes bouteilles, de mettre le vin au frais et d\'ouvrir les vins qui n\'attendent plus.', url: '#/accueil' }])
  }

  const cache = new Map<string, Payload[]>()
  let sent = 0
  let removed = 0
  for (const s of subs) {
    if (!cache.has(s.household_id)) cache.set(s.household_id, await payloadsFor(s.household_id))
    for (const payload of cache.get(s.household_id)!) {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload), { TTL: 6 * 3600 })
        sent++
      } catch (e) {
        const status = (e as { statusCode?: number }).statusCode
        if (status === 404 || status === 410) {
          await admin.from('push_subscriptions').delete().eq('endpoint', s.endpoint)
          removed++
          break
        }
      }
    }
  }
  return json({ sent, removed })
})

type WishRow = {
  id: string; name: string; why: string | null; source: string; target_price: number; alert_sent_at: string | null; alert_sent_price: number | null
  cellar_wines: { producer: string | null; appellation: string | null; cuvee: string | null; color: string; vintage: number | null; volume_cl: number } | null
}
/** Au plus 10 alertes par foyer (les plus anciennes), cherchées en parallèle. */
const MAX_ALERTS = 10

async function priceAlerts(admin: ReturnType<typeof createClient>, anthropic: Anthropic, h: string): Promise<Payload[]> {
  const { data } = await admin.from('cellar_wishlist')
    .select('id, name, why, source, target_price, alert_sent_at, alert_sent_price, cellar_wines(producer, appellation, cuvee, color, vintage, volume_cl)')
    .eq('household_id', h).eq('done', false).not('target_price', 'is', null).order('created_at').limit(MAX_ALERTS)
  const wishes = (data ?? []) as unknown as WishRow[]
  const results = await Promise.all(wishes.map(async (w) => {
    try {
      const wine = w.cellar_wines
      const r = wine
        ? await searchPrice(anthropic, `${[wine.producer, wine.appellation, wine.cuvee].filter(Boolean).join(' · ')}, ${wine.color}`, wine.vintage, wine.volume_cl)
        : await searchPrice(anthropic, `${w.name}${w.source === 'racheter' && w.why ? ` (${w.why})` : ''}`, null)
      const price = r.low_eur ?? r.price_eur
      const now = new Date().toISOString()
      await admin.from('cellar_wishlist').update({ last_price: price, last_price_at: now, last_price_note: r.note, last_price_url: r.source }).eq('id', w.id)
      if (price == null || price > Number(w.target_price)) return null
      // Pas deux fois la même alerte : seulement si le prix a encore baissé, ou après 30 jours
      const recent = w.alert_sent_at && Date.now() - Date.parse(w.alert_sent_at) < 30 * 86400000
      if (recent && w.alert_sent_price != null && price >= Number(w.alert_sent_price)) return null
      await admin.from('cellar_wishlist').update({ alert_sent_at: now, alert_sent_price: price }).eq('id', w.id)
      return { w, price, note: r.note }
    } catch (e) {
      console.error('alerte prix', w.id, e)
      return null
    }
  }))
  return results.filter((x) => x != null).map(({ w, price, note }) => ({
    title: `🔔 ${w.name} à ${price.toLocaleString('fr-FR')} €`,
    body: `Sous ton prix cible de ${Number(w.target_price).toLocaleString('fr-FR')} €.${note ? ` ${note}` : ''}`,
    url: '#/achats',
  }))
}
