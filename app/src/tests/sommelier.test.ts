// Ma Cave, accords : quelles bouteilles le sommelier peut proposer selon l'occasion.
import { describe, expect, it } from 'vitest'
import { asOccasion, choices, levels } from '../../../supabase/functions/_shared/sommelier.ts'

const cave = (prices: Record<string, number | string | null>) => Object.entries(prices).map(([id, price_eur]) => ({ id, price_eur }))
const ids = (c: { wine: { id: string } }[]) => c.map((x) => x.wine.id)

describe('niveaux de prix', () => {
  it('compare chaque vin au reste de la cave', () => {
    expect(Object.fromEntries(levels(cave({ a: 8, b: 9, c: 18, d: 20, e: 60, f: 120 })))).toEqual({ a: 'simple', b: 'simple', c: 'bonne', d: 'bonne', e: 'grande', f: 'grande' })
    expect(Object.fromEntries(levels(cave({ a: 5, b: 7, c: 12 })))).toEqual({ a: 'simple', b: 'bonne', c: 'grande' })
  })
  it('lit les prix écrits en texte, ignore ceux qui manquent', () => {
    const l = levels(cave({ a: '9.50', b: '100.00', c: null, d: 0 }))
    expect([l.get('a'), l.get('b'), l.has('c'), l.has('d')]).toEqual(['simple', 'grande', false, false])
  })
  it('ne distingue pas des prix identiques, sauf celui qui dépasse', () => {
    expect([...levels(cave({ a: 18, b: 18, c: 18 })).values()]).toEqual(['bonne', 'bonne', 'bonne'])
    expect(levels(cave({ a: 18, b: 18, c: 18, d: 18, e: 90 })).get('e')).toBe('grande')
    expect(levels(cave({ a: 18 })).get('a')).toBe('bonne')
    expect(levels([]).size).toBe(0)
  })
})

describe('bouteilles proposables', () => {
  const wines = cave({ petit: 8, moyen: 20, grand: 150, inconnu: null })
  it('un repas simple ne montre pas les plus belles bouteilles', () => {
    expect(ids(choices(wines, 'simple', []))).toEqual(['petit', 'moyen', 'inconnu'])
  })
  it('un repas simple garde tout quand les prix se ressemblent', () => {
    expect(ids(choices(cave({ a: 9, b: 10 }), 'simple', []))).toEqual(['a', 'b'])
    expect(ids(choices(cave({ a: 12, b: 14, c: 15, d: 18 }), 'simple', []))).toEqual(['a', 'b', 'c', 'd'])
    expect(ids(choices(cave({ a: null, b: null }), 'simple', []))).toEqual(['a', 'b'])
  })
  it('les autres occasions, ou une ancienne version de l\'app, montrent toute la cave', () => {
    for (const o of ['bonne', 'grande', null] as const) expect(ids(choices(wines, o, []))).toEqual(['petit', 'moyen', 'grand', 'inconnu'])
  })
  it('retire les vins déjà proposés sans changer le niveau des autres', () => {
    const left = choices(wines, 'simple', ['petit', 'inconnu'])
    expect(left).toEqual([{ wine: wines[1], level: 'bonne' }])
    expect(choices(wines, 'simple', ['petit', 'moyen', 'inconnu'])).toEqual([])
  })
})

it('une occasion inconnue est ignorée', () => {
  expect([asOccasion('grande'), asOccasion('fête'), asOccasion(undefined), asOccasion(3)]).toEqual(['grande', null, null, null])
})
