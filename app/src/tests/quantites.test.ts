// Quantités : lecture, affichage, arrondi « de cuisine », mise à l'échelle, quantités à acheter.
import { describe, expect, it } from 'vitest'
import { formatQty, ingKey, parseQty, roundQty, scaledQty, scaleText } from '../lib/recipes'
import { formatAmount, packAmount } from '../lib/shopping'

describe('parseQty', () => {
  it('lit les décimales à virgule et les fractions', () => {
    expect(parseQty('1,5')).toBe(1.5)
    expect(parseQty('1/2')).toBe(0.5)
    expect(parseQty('3')).toBe(3)
  })
  it('refuse ce qui n\'est pas une quantité', () => {
    expect(parseQty('')).toBeNull()
    expect(parseQty('abc')).toBeNull()
    expect(parseQty('3/0')).toBeNull()
  })
})

describe('formatQty', () => {
  it('affiche les fractions courantes', () => {
    expect(formatQty(0.5)).toBe('½')
    expect(formatQty(1.5)).toBe('1½')
    expect(formatQty(1 / 3)).toBe('⅓')
    expect(formatQty(2.75)).toBe('2¾')
  })
  it('affiche les autres nombres à la française', () => {
    expect(formatQty(2)).toBe('2')
    expect(formatQty(12.5)).toBe('12,5')
    expect(formatQty(150.4)).toBe('150')
    expect(formatQty(null)).toBe('')
  })
})

describe('roundQty (après changement du nombre de parts)', () => {
  it('arrondit les grammes à un pas raisonnable', () => {
    expect(roundQty(66.7, 'g')).toBe(65)
    expect(roundQty(13.4, 'g')).toBe(13)
    expect(roundQty(333, 'g')).toBe(330)
    expect(roundQty(1234, 'g')).toBe(1250)
  })
  it('ne descend jamais à zéro', () => {
    expect(roundQty(0.1, 'g')).toBe(1)
    expect(roundQty(0.1, null)).toBe(0.25)
  })
  it('arrondit les pièces et cuillères au demi', () => {
    expect(roundQty(2.67, null)).toBe(2.5)
    expect(roundQty(1.33, 'c. à s.')).toBe(1.5)
  })
})

describe('mise à l\'échelle', () => {
  it('garde la quantité exacte pour le nombre de parts d\'origine', () => {
    expect(scaledQty(66.7, 'g', 1)).toBe('66,7')
    expect(scaledQty(200, 'g', 1.5)).toBe('300')
    expect(scaledQty(null, 'g', 2)).toBe('')
  })
  it('recalcule les quantités écrites dans les étapes, sans toucher aux durées ni aux températures', () => {
    expect(scaleText('Ajouter 80 g de sucre et 20 cl de lait, cuire 30 min à 180 °C', 2))
      .toBe('Ajouter 160 g de sucre et 40 cl de lait, cuire 30 min à 180 °C')
    expect(scaleText('1,5 kg de pommes et 2 c. à s. de sucre', 2)).toBe('3 kg de pommes et 4 c. à s. de sucre')
    expect(scaleText('Moule de 24 cm', 2)).toBe('Moule de 24 cm')
  })
})

describe('ingKey (rapprochement des ingrédients)', () => {
  it('ignore accents, majuscules et pluriel', () => {
    expect(ingKey('Oignons')).toBe(ingKey('oignon'))
    expect(ingKey('Œufs')).toBe(ingKey('oeuf'))
    expect(ingKey('Pois chiches')).toBe(ingKey('pois chiche'))
    expect(ingKey('Échalote')).toBe(ingKey('echalotes'))
  })
})

describe('formatAmount (quantité à acheter)', () => {
  it('arrondit au-dessus et choisit l\'unité lisible', () => {
    expect(formatAmount(66.7, 'g')).toBe('70 g')
    expect(formatAmount(15.2, 'g')).toBe('16 g')
    expect(formatAmount(1500, 'g')).toBe('1½ kg')
    expect(formatAmount(250, 'ml')).toBe('25 cl')
    expect(formatAmount(2000, 'ml')).toBe('2 l')
    expect(formatAmount(3, null)).toBe('3')
    expect(formatAmount(null, 'g')).toBe('')
  })
})

describe('packAmount (conditionnement)', () => {
  const paquet150 = { pack_size: 150, pack_unit: 'g', pack_label: 'paquet' }
  it('compte les paquets nécessaires', () => {
    expect(packAmount(260, 'g', paquet150)).toBe('2 paquets de 150 g')
    expect(packAmount(100, 'g', paquet150)).toBe('1 paquet de 150 g')
    expect(packAmount(300, 'g', paquet150)).toBe('2 paquets de 150 g')
  })
  it('accorde le libellé et prend « paquet » par défaut', () => {
    expect(packAmount(3, null, { pack_size: 1, pack_unit: '', pack_label: 'boîte' })).toBe('3 boîtes de 1')
    expect(packAmount(200, 'g', { ...paquet150, pack_label: null })).toBe('2 paquets de 150 g')
  })
  it('ne propose rien si l\'unité ne correspond pas', () => {
    expect(packAmount(2, null, paquet150)).toBeNull()
    expect(packAmount(260, 'g', undefined)).toBeNull()
  })
})
