// Lecture d'une ligne d'ingrédient, rayon deviné, extraction d'une recette depuis une page web.
import { describe, expect, it } from 'vitest'
import { guessAisleName } from '../../../supabase/functions/_shared/aisleRules.ts'
import { extractFromHtml, findRecipeJsonLd, htmlToText, isBotChallenge } from '../../../supabase/functions/import-recipe/extract.ts'
import { parseIngredientLine } from '../lib/parseLine'

describe('parseIngredientLine', () => {
  it('quantité, unité et nom', () => {
    expect(parseIngredientLine('200 g de farine')).toEqual({ name: 'farine', quantity: 200, unit: 'g', note: null })
    expect(parseIngredientLine('- 100 ml lait')).toEqual({ name: 'lait', quantity: 100, unit: 'ml', note: null })
  })
  it('précision après la virgule ou entre parenthèses', () => {
    expect(parseIngredientLine('2 oignons, émincés')).toEqual({ name: 'oignons', quantity: 2, unit: null, note: 'émincés' })
    expect(parseIngredientLine("3 gousses d'ail (hachées)")).toEqual({ name: 'ail', quantity: 3, unit: 'gousse', note: 'hachées' })
  })
  it('fractions et unités écrites en toutes lettres', () => {
    expect(parseIngredientLine("1½ c. à s. d'huile d'olive")).toEqual({ name: "huile d'olive", quantity: 1.5, unit: 'c. à s.', note: null })
    expect(parseIngredientLine('1/2 citron')).toEqual({ name: 'citron', quantity: 0.5, unit: null, note: null })
    expect(parseIngredientLine('2 cuillères à soupe de sucre')).toEqual({ name: 'sucre', quantity: 2, unit: 'c. à s.', note: null })
  })
  it('sans quantité, la virgule fait partie du nom', () => {
    expect(parseIngredientLine('sel, poivre')).toEqual({ name: 'sel, poivre', quantity: null, unit: null, note: null })
  })
  it('ignore les lignes vides', () => {
    expect(parseIngredientLine('   ')).toBeNull()
    expect(parseIngredientLine('-')).toBeNull()
  })
})

describe('guessAisleName', () => {
  it('reconnaît les articles courants', () => {
    expect(guessAisleName('Carottes')).toBe('Fruits & légumes')
    expect(guessAisleName('Lardons')).toBe('Boucherie / poisson')
    expect(guessAisleName('Œufs')).toBe('Crèmerie')
    expect(guessAisleName('Poivre')).toBe('Épicerie')
    expect(guessAisleName('Poivron rouge')).toBe('Fruits & légumes')
    expect(guessAisleName('Vin blanc')).toBe('Boissons')
  })
  it("préfère l'expression la plus précise", () => {
    expect(guessAisleName('Lait de coco')).toBe('Épicerie')
    expect(guessAisleName('Lait')).toBe('Crèmerie')
    expect(guessAisleName('Thon frais')).toBe('Boucherie / poisson')
    expect(guessAisleName('Thon')).toBe('Épicerie')
  })
  it('renvoie null quand rien ne correspond', () => {
    expect(guessAisleName('Papier cuisson')).toBeNull()
  })
})

describe('extraction de recette (pages web)', () => {
  const page = (ld: unknown, body = '') =>
    `<html><head><title>Ma page</title><script type="application/ld+json">${JSON.stringify(ld)}</script></head><body>${body}</body></html>`

  it('trouve la recette dans un @graph et retire ce qui ne sert pas', () => {
    const r = findRecipeJsonLd(page({
      '@context': 'https://schema.org',
      '@graph': [{ '@type': 'WebPage', name: 'x' }, { '@type': 'Recipe', name: 'Tarte', review: [{}], author: 'A', recipeYield: '6' }],
    }))
    expect(r).toEqual({ '@type': 'Recipe', name: 'Tarte', recipeYield: '6' })
  })
  it('accepte un @type multiple et saute un bloc JSON-LD mal formé', () => {
    const html = '<script type="application/ld+json">{ pas du json</script>' + page({ '@type': ['Recipe', 'NewsArticle'], name: 'Soupe' })
    expect(findRecipeJsonLd(html)?.name).toBe('Soupe')
  })
  it('renvoie null sans recette', () => {
    expect(findRecipeJsonLd(page({ '@type': 'Article', name: 'Blog' }))).toBeNull()
  })
  it('convertit le HTML en texte lisible', () => {
    const text = htmlToText('<style>p{}</style><script>var a=1</script><p>Sel &amp; poivre</p><p>Cuire&nbsp;10&#160;min</p><br>Fin')
    expect(text).toBe('Sel & poivre\nCuire 10 min\nFin')
  })
  it('détecte les pages anti-robots', () => {
    expect(isBotChallenge('<title>Just a moment...</title>')).toBe(true)
    expect(isBotChallenge('<h1>Tarte aux pommes</h1>')).toBe(false)
  })
  it('lit le titre og:title en priorité', () => {
    const html = '<meta property="og:title" content="Tarte fine"><title>Accueil</title>'
    expect(extractFromHtml(html).title).toBe('Tarte fine')
  })
})
