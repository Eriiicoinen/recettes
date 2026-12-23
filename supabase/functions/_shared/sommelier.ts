// Ma Cave, accords : quelles bouteilles montrer au sommelier selon l'occasion.
// Le tri se fait ici, pas dans la consigne : une bouteille absente de la liste ne peut pas être proposée.

export const OCCASIONS = ['simple', 'bonne', 'grande'] as const
export type Occasion = (typeof OCCASIONS)[number]
export const asOccasion = (v: unknown): Occasion | null => OCCASIONS.find((o) => o === v) ?? null

type Priced = { id: string; price_eur: number | string | null }

/** Valeur sous laquelle se trouve la part `q` des prix (déjà triés). */
function quantile(sorted: number[], q: number) {
  const at = (sorted.length - 1) * q, low = Math.floor(at)
  return sorted[low] + (sorted[Math.min(low + 1, sorted.length - 1)] - sorted[low]) * (at - low)
}

/**
 * Niveau de chaque vin par rapport au reste de la cave : le tiers le moins cher est « simple », le tiers le plus cher
 * « grande ». Relatif, car une belle bouteille n'a pas le même prix dans toutes les caves. Prix inconnu : pas de niveau.
 */
export function levels(wines: Priced[]): Map<string, Occasion> {
  const priced = wines.filter((w) => w.price_eur != null && Number(w.price_eur) > 0).map((w) => ({ id: w.id, price: Number(w.price_eur) }))
  if (!priced.length) return new Map()
  const sorted = priced.map((w) => w.price).sort((a, b) => a - b)
  const low = quantile(sorted, 1 / 3), high = quantile(sorted, 2 / 3)
  // Prix tous identiques : low = high, personne n'est « simple » ni « grande »
  return new Map(priced.map(({ id, price }) => [id, price >= high && price > low ? 'grande' : price <= low && price < high ? 'simple' : 'bonne']))
}

/** Une bouteille n'est écartée d'un repas simple que si elle coûte nettement plus que le prix médian de la cave. */
const FAR_ABOVE = 1.5

/** Les vins que le sommelier peut proposer : sans les plus belles bouteilles pour un repas simple, ni ceux déjà vus. */
export function choices<W extends Priced>(wines: W[], occasion: Occasion | null, avoid: string[]): { wine: W; level: Occasion | null }[] {
  const level = levels(wines)
  const prices = wines.map((w) => Number(w.price_eur)).filter((p) => p > 0).sort((a, b) => a - b)
  const tooFine = (c: { wine: W; level: Occasion | null }) => c.level === 'grande' && Number(c.wine.price_eur) >= quantile(prices, 0.5) * FAR_ABOVE
  return wines.map((wine) => ({ wine, level: level.get(wine.id) ?? null }))
    .filter((c) => !(occasion === 'simple' && tooFine(c)) && !avoid.includes(c.wine.id))
}

/** Consigne ajoutée selon l'occasion. */
export const OCCASION_RULES: Record<Occasion, string> = {
  simple: 'C\'est un repas simple : préfère le niveau « simple », et le niveau « bonne » si l\'accord est nettement meilleur.',
  bonne: 'Il veut une bonne bouteille, sans sortir les plus belles : préfère le niveau « bonne ». Prends le niveau « simple » si l\'accord est nettement meilleur, et le niveau « grande » seulement si rien d\'autre ne convient.',
  grande: 'C\'est une grande occasion : préfère le niveau « grande », surtout à son apogée. Prends le niveau « bonne » si l\'accord est nettement meilleur, et évite le niveau « simple ».',
}
