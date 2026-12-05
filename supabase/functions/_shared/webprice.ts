// Prix d'un vin cherché sur internet (cavistes en ligne français) : utilisé par la fonction cellar (fiche du vin,
// liste d'envies, mode « en magasin ») et par cellar-reminders (alertes prix hebdomadaires).
import Anthropic from 'npm:@anthropic-ai/sdk@1.10.0'
import { zodOutputFormat } from 'npm:@anthropic-ai/sdk@1.10.0/helpers/zod'
import { z } from 'npm:zod@4.6.7'

// web_search_20260209 est documenté pour Sonnet 5.5 (pas pour Haiku 5.5) ; l'extraction finale se fait avec Haiku.
const WEB_MODEL = Deno.env.get('CELLAR_WEB_MODEL') || 'claude-sonnet-5-5'
const EXTRACT_MODEL = Deno.env.get('CELLAR_MODEL') || 'claude-haiku-5-5'

const schema = z.object({
  price_eur: z.number().nullable().describe('Prix d\'une bouteille en euros retenu ; null si aucun prix fiable n\'a été trouvé'),
  low_eur: z.number().nullable().describe('Prix le plus bas trouvé pour ce vin (même millésime de préférence), null si inconnu'),
  source: z.string().nullable().describe('Adresse (URL) de la page d\'où vient le prix le plus bas, sinon du prix retenu'),
  note: z.string().nullable().describe('Une phrase courte : où et à quel prix, ex. « 17,90 € chez Lavinia, 16,50 € chez Nicolas »'),
})
export type WebPrice = z.infer<typeof schema>

export class PriceError extends Error {}

/** Cherche les offres en ligne d'un vin et en tire un prix typique (médiane) et le prix le plus bas. */
export async function searchPrice(anthropic: Anthropic, name: string, vintage: number | null, volumeCl = 75): Promise<WebPrice> {
  const messages: Anthropic.MessageParam[] = [{
    role: 'user',
    content: `Cherche sur internet le prix actuel en France d'une bouteille de ce vin : ${name}, ${vintage ?? 'non millésimé'}, ${volumeCl} cl.
Regarde les cavistes et sites de vente en ligne français (2 ou 3 offres si possible, de préférence le même millésime). Termine par un court résumé : les prix trouvés, avec le site et l'adresse de chaque page. Si tu ne trouves pas ce vin précisément, dis-le.`,
  }]
  let found = ''
  for (let i = 0; i < 4; i++) {
    const response = await anthropic.messages.create({
      model: WEB_MODEL,
      max_tokens: 16000,
      output_config: { effort: 'low' },
      tools: [{ type: 'web_search_20260209', name: 'web_search', max_uses: 3, user_location: { type: 'approximate', country: 'FR' } }],
      messages,
    })
    if (response.stop_reason === 'pause_turn') {
      messages.push({ role: 'assistant', content: response.content })
      continue
    }
    if (response.stop_reason === 'refusal') throw new PriceError('Claude n\'a pas pu faire cette recherche.')
    found = response.content.filter((b): b is Anthropic.TextBlock => b.type === 'text').map((b) => b.text).join('\n').trim()
    break
  }
  if (!found) throw new PriceError('La recherche n\'a rien donné, réessaie plus tard.')
  const r = await anthropic.messages.parse({
    model: EXTRACT_MODEL,
    max_tokens: 2000,
    output_config: { effort: 'low', format: zodOutputFormat(schema) },
    system: `Tu extrais des prix d'un compte rendu de recherche. Retiens le prix d'une bouteille de ${volumeCl} cl du vin demandé (même millésime de préférence) : s'il y a plusieurs offres, price_eur est un prix typique (la médiane), low_eur le plus bas. Si le compte rendu dit ne pas avoir trouvé ce vin, price_eur = null et low_eur = null.`,
    messages: [{ role: 'user', content: `Vin : ${name} ${vintage ?? ''}\n\nCompte rendu de recherche :\n${found}` }],
  })
  const out = r.parsed_output
  if (!out) throw new PriceError('Réponse illisible, réessaie.')
  const round = (v: number | null) => (v == null || !(v >= 0) ? null : Math.round(v * 100) / 100)
  return { price_eur: round(out.price_eur), low_eur: round(out.low_eur), source: out.source, note: out.note }
}
