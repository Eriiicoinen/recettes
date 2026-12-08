import { Sparkles } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { CAVE_URL, cellarLabel, inCellar, useCellarStock } from '../../lib/cellar'
import { suggestMealDrinks, type Drink, type MealDrinks } from '../../lib/recipes'
import Sheet from '../Sheet'

/** « Qu'est-ce qu'on boit ? » pour un repas entier : un accord pour l'ensemble des plats, le dessert à part. */
export default function MealDrinksSheet({ title, dishes, householdId, onClose }: {
  title: string; dishes: { recipe_id: string | null; name: string }[]; householdId: string | undefined; onClose: () => void
}) {
  const cellar = useCellarStock(householdId)
  const [result, setResult] = useState<MealDrinks | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const ask = useCallback(async () => {
    setBusy(true)
    setError('')
    try { setResult(await suggestMealDrinks(dishes)) } catch (e) { setError((e as Error).message) }
    setBusy(false)
  }, [dishes])

  // Demande dès l'ouverture : c'est pour ça qu'on a ouvert le panneau
  useEffect(() => { void ask() }, [])

  const list = (drinks: Drink[]) => (
    <ul className="drinks">
      {drinks.map((d, i) => (
        <li key={i}>
          <span className={`drink-dot ${d.style}`} aria-hidden="true" />
          <span><strong>{d.name}</strong> <span className="muted small">{d.style}</span><br /><span className="muted small">{d.why}</span>
            {inCellar(d.name, d.style, cellar).map((w) => (
              <a key={w.id} className="in-cellar" href={`${CAVE_URL}/vin/${w.id}`}>✓ Dans ta cave : {cellarLabel(w)}{w.count > 1 ? ` (×${w.count})` : ''}</a>
            ))}
          </span>
        </li>
      ))}
    </ul>
  )

  return (
    <Sheet title="Qu'est-ce qu'on boit ?" onClose={onClose}>
      <div className="stack">
        <p className="muted small" style={{ margin: 0 }}>{title} : {dishes.map((d) => d.name).join(' + ')}</p>
        {busy && !result && <p className="muted">Claude réfléchit à l'ensemble du repas…</p>}
        {result && result.meal.length > 0 && (
          <>
            {result.dessert && <h3 style={{ margin: 0 }}>Avec le repas</h3>}
            {list(result.meal)}
          </>
        )}
        {result?.dessert && result.dessert.drinks.length > 0 && (
          <>
            <h3 style={{ margin: 0 }}>Avec le dessert <span className="muted small">{result.dessert.dish}</span></h3>
            {list(result.dessert.drinks)}
          </>
        )}
        {error && <p className="error" style={{ margin: 0 }}>{error}</p>}
        {(result || error) && (
          <button className="btn ghost" disabled={busy} onClick={() => void ask()}>
            <Sparkles size={16} /> {busy ? 'Un instant…' : result ? 'Autres idées' : 'Réessayer'}
          </button>
        )}
        {cellar.length > 0 && <a className="small" href={`${CAVE_URL}/accueil`}>🍷 Choisir dans Ma Cave ({cellar.reduce((n, w) => n + w.count, 0)} bouteilles)</a>}
      </div>
    </Sheet>
  )
}
