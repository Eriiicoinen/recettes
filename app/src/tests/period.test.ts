// Découpe des périodes (menu et courses) : règle partagée par l'app, les fonctions Supabase et la base (period_of).
import { describe, expect, it } from 'vitest'
import { addDaysISO, periodOf, type StoredPeriod } from '../../../supabase/functions/_shared/period.ts'

// Repères : le 7, le 14, le 21 et le 28 décembre 2026 sont des lundis.
const LUNDI = 1

describe('semaines par défaut', () => {
  it('commence le jour réglé (lundi)', () => {
    expect(periodOf('2026-12-10', LUNDI, [])).toEqual({ start: '2026-12-07', days: 7, custom: false })
  })
  it('commence le jour réglé (dimanche, samedi)', () => {
    expect(periodOf('2026-12-10', 0, []).start).toBe('2026-12-06')
    expect(periodOf('2026-12-10', 6, []).start).toBe('2026-12-05')
  })
  it('le premier jour appartient à sa propre semaine', () => {
    expect(periodOf('2026-12-07', LUNDI, []).start).toBe('2026-12-07')
    expect(periodOf('2026-12-06', LUNDI, []).start).toBe('2026-11-30')
  })
})

describe('périodes personnalisées', () => {
  const vacances: StoredPeriod[] = [{ start: '2026-12-20', days: 10 }] // du 20 au 29 décembre

  it("s'appliquent telles quelles, jusqu'au dernier jour", () => {
    expect(periodOf('2026-12-20', LUNDI, vacances)).toEqual({ start: '2026-12-20', days: 10, custom: true })
    expect(periodOf('2026-12-29', LUNDI, vacances)).toEqual({ start: '2026-12-20', days: 10, custom: true })
  })

  it('la période suivante commence le lendemain et va jusqu\'au prochain début de semaine', () => {
    // 30 décembre (mercredi) → lundi 4 janvier : 5 jours, assez long pour rester seul
    expect(periodOf('2026-12-30', LUNDI, vacances)).toEqual({ start: '2026-12-30', days: 5, custom: false })
  })

  it("un morceau de moins de 4 jours après une période personnalisée rejoint la semaine suivante", () => {
    const p: StoredPeriod[] = [{ start: '2026-12-14', days: 12 }] // du 14 au 25 décembre
    // 26-27 décembre (2 jours) fusionnés avec la semaine du 28 : du 26 décembre au 3 janvier
    expect(periodOf('2026-12-26', LUNDI, p)).toEqual({ start: '2026-12-26', days: 9, custom: false })
    expect(periodOf('2027-01-03', LUNDI, p)).toEqual({ start: '2026-12-26', days: 9, custom: false })
    expect(periodOf('2027-01-04', LUNDI, p).start).toBe('2027-01-04')
  })

  it('un morceau de moins de 4 jours avant une période personnalisée rejoint la semaine précédente', () => {
    const p: StoredPeriod[] = [{ start: '2026-12-23', days: 7 }]
    // 21-22 décembre (2 jours) ajoutés à la semaine du 14 : du 14 au 22 décembre
    expect(periodOf('2026-12-21', LUNDI, p)).toEqual({ start: '2026-12-14', days: 9, custom: false })
    expect(periodOf('2026-12-15', LUNDI, p)).toEqual({ start: '2026-12-14', days: 9, custom: false })
  })

  it('un morceau de 4 jours reste seul', () => {
    const p: StoredPeriod[] = [{ start: '2026-12-25', days: 7 }]
    expect(periodOf('2026-12-22', LUNDI, p)).toEqual({ start: '2026-12-21', days: 4, custom: false })
  })

  it('un trou court entre deux périodes personnalisées forme une période', () => {
    const p: StoredPeriod[] = [{ start: '2026-12-10', days: 5 }, { start: '2026-12-17', days: 5 }]
    expect(periodOf('2026-12-15', LUNDI, p)).toEqual({ start: '2026-12-15', days: 2, custom: false })
  })
})

describe('les périodes se suivent sans trou ni chevauchement', () => {
  const cas: [string, number, StoredPeriod[]][] = [
    ['aucune période personnalisée', LUNDI, []],
    ['vacances de 10 jours', LUNDI, [{ start: '2026-12-20', days: 10 }]],
    ['deux périodes rapprochées, semaine au dimanche', 0, [{ start: '2026-12-10', days: 5 }, { start: '2026-12-17', days: 5 }]],
    ['périodes de 1 et 28 jours', 3, [{ start: '2026-12-02', days: 1 }, { start: '2027-01-11', days: 28 }]],
  ]
  for (const [nom, dow, stored] of cas) {
    it(nom, () => {
      let start = periodOf('2026-11-16', dow, stored).start
      for (let i = 0; i < 20; i++) {
        const p = periodOf(start, dow, stored)
        expect(p.start).toBe(start)
        expect(p.days).toBeGreaterThan(0)
        if (!p.custom) expect(p.days).toBeLessThanOrEqual(10)
        // chaque jour de la période renvoie la même période
        for (let d = 0; d < p.days; d++) expect(periodOf(addDaysISO(start, d), dow, stored)).toEqual(p)
        start = addDaysISO(start, p.days)
      }
    })
  }
})
