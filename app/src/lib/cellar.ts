// Lien avec l'app sœur Ma Cave (même foyer, tables cellar_*) : quels vins conseillés sont déjà en cave ?
import { useEffect, useState } from 'react'
import { supabase } from './supabase'

// Adresse de Ma Cave pour cette instance (VITE_CAVE_URL, ex. la version d'Alexandre) ; par défaut, celle d'Eric
export const CAVE_URL = ((import.meta.env?.VITE_CAVE_URL as string | undefined) || 'https://eriiicoinen.github.io/cave/') + '#'

export type CellarWine = { id: string; producer: string | null; cuvee: string | null; appellation: string | null; vintage: number | null; color: string; count: number }

const norm = (s: string | null | undefined) =>
  (s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
const STOP = new Set(['de', 'du', 'des', 'la', 'le', 'les', 'et', 'vin', 'rouge', 'blanc', 'rose', 'aoc', 'aop', 'cotes', 'cote'])

/** Vins en cave (au moins une bouteille). Vide si Ma Cave n'est pas utilisée. */
export function useCellarStock(householdId: string | undefined) {
  const [wines, setWines] = useState<CellarWine[]>([])
  useEffect(() => {
    if (!householdId) return
    supabase.from('cellar_wines').select('id, producer, cuvee, appellation, vintage, color, cellar_bottles(id)').eq('household_id', householdId)
      .then(({ data }) => {
        setWines(((data ?? []) as unknown as (Omit<CellarWine, 'count'> & { cellar_bottles: { id: string }[] })[])
          .map(({ cellar_bottles, ...w }) => ({ ...w, count: cellar_bottles.length }))
          .filter((w) => w.count > 0))
      }, () => setWines([]))
  }, [householdId])
  return wines
}

/** Vins de la cave qui correspondent à une suggestion (« Saint-Joseph rouge », « Chablis »…). */
export function inCellar(suggestion: string, style: string, wines: CellarWine[]) {
  const words = norm(suggestion).split(' ').filter((t) => t.length > 2 && !STOP.has(t))
  if (!words.length) return []
  return wines.filter((w) => {
    const hay = ` ${norm(`${w.appellation ?? ''} ${w.cuvee ?? ''} ${w.producer ?? ''}`)} `
    const hit = words.filter((t) => hay.includes(` ${t} `) || hay.includes(` ${t}`)).length
    return hit === words.length && (style === 'autre' || w.color === style || !['rouge', 'blanc', 'rosé'].includes(style))
  })
}

export const cellarLabel = (w: CellarWine) => `${[w.appellation, w.cuvee].filter(Boolean).join(' · ') || w.producer}${w.vintage ? ` ${w.vintage}` : ''}`
