// Coût des appels Claude : chaque réponse de l'API est lue au passage (fetch du client Anthropic)
// et rattachée à la demande en cours, puis enregistrée dans cellar_ai_usage.
import { AsyncLocalStorage } from 'node:async_hooks'
import { createClient } from 'npm:@supabase/supabase-js@2.119.2'

type Call = { model: string; input: number; output: number; cacheRead: number; cacheWrite: number; searches: number }
type Ctx = { action: string; userId: string | null; calls: Call[] }
const store = new AsyncLocalStorage<Ctx>()

// Prix publics en $ par million de tokens (déc. 2026). Recherche web : 10 $ / 1 000.
// Haiku 5.5 a deux grilles : au-delà de 100 000 tokens d'entrée, 0,50 / 2,50.
// Si Anthropic change ses tarifs : secret CLAUDE_PRICES (JSON, mêmes clés), ex.
// {"claude-sonnet-5-5":{"in":2,"out":10,"read":0.1,"write":2.5},"web_search":0.01} — fusionné avec ce tableau, sans redéployer.
type Price = { in: number; out: number; read: number; write: number; long?: { in: number; out: number } }
const PRICES: Record<string, Price> = {
  'claude-haiku-5-5': { in: 0.10, out: 0.50, read: 0.01, write: 0.125, long: { in: 0.50, out: 2.50 } },
  'claude-sonnet-5-5': { in: 2, out: 10, read: 0.10, write: 2.50 },
  'claude-opus-5-5': { in: 4, out: 20, read: 0.20, write: 5 },
}
let SEARCH = 0.01
try {
  const o = JSON.parse(Deno.env.get('CLAUDE_PRICES') || '{}') as Record<string, Partial<Price> | number>
  for (const [k, v] of Object.entries(o)) {
    if (k === 'web_search' && typeof v === 'number') SEARCH = v
    else if (typeof v === 'object' && v && typeof v.in === 'number' && typeof v.out === 'number') PRICES[k] = { ...v, in: v.in, out: v.out, read: v.read ?? v.in * 0.1, write: v.write ?? v.in * 1.25 }
  }
} catch { console.error('CLAUDE_PRICES illisible : tarifs par défaut') }

export function costOf(c: Call): number {
  const key = Object.keys(PRICES).find((k) => c.model.startsWith(k))
  const p = key ? PRICES[key] : PRICES['claude-sonnet-5-5'] // modèle inconnu : estimation prudente
  const longPrompt = p.long && c.input + c.cacheRead + c.cacheWrite > 100_000
  const f = longPrompt ? p.long!.in / p.in : 1
  return (c.input * (longPrompt ? p.long!.in : p.in) + c.output * (longPrompt ? p.long!.out : p.out)
    + c.cacheRead * p.read * f + c.cacheWrite * p.write * f) / 1e6 + c.searches * SEARCH
}

/** fetch à donner au client Anthropic : relève l'usage de chaque réponse. */
export const trackingFetch: typeof fetch = async (input, init) => {
  const res = await fetch(input, init)
  const ctx = store.getStore()
  if (ctx && res.ok && (res.headers.get('content-type') ?? '').includes('application/json')) {
    try {
      const j = await res.clone().json()
      const u = j?.usage
      if (u && j.model) ctx.calls.push({
        model: j.model, input: u.input_tokens ?? 0, output: u.output_tokens ?? 0,
        cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0,
        searches: u.server_tool_use?.web_search_requests ?? 0,
      })
    } catch { /* réponse illisible : on n'enregistre rien */ }
  }
  return res
}

const admin = () => createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } })

/** Exécute une demande en relevant ses appels Claude, puis les enregistre (sans bloquer la réponse en cas d'échec). */
export async function withUsage<T>(fn: (ctx: Ctx) => Promise<T>): Promise<T> {
  const ctx: Ctx = { action: '?', userId: null, calls: [] }
  try {
    return await store.run(ctx, () => fn(ctx))
  } finally {
    if (ctx.calls.length) {
      const request_id = crypto.randomUUID()
      const rows = ctx.calls.map((c) => ({
        user_id: ctx.userId, request_id, action: ctx.action, model: c.model,
        input_tokens: c.input, output_tokens: c.output, cache_read_tokens: c.cacheRead, cache_write_tokens: c.cacheWrite,
        web_searches: c.searches, cost_usd: Math.round(costOf(c) * 1e6) / 1e6,
      }))
      const { error } = await admin().from('cellar_ai_usage').insert(rows)
      if (error) console.error('usage', error.message)
    }
  }
}
