import { CookingPot } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { takeAuthError } from '../lib/launch'
import { supabase } from '../lib/supabase'

// E-mail + mot de passe, connexion directement dans l'app installée (y compris sur iPhone).
// Pas d'inscription libre : les comptes sont créés sur invitation (supabase/invite.mjs), la personne choisit
// son mot de passe en ouvrant le lien reçu (même écran que « Mot de passe oublié »).
export default function Login() {
  const [mode, setMode] = useState<'signin' | 'reset'>('signin')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(() => takeAuthError() ?? '')
  const [info, setInfo] = useState('')

  async function submit(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    setError('')
    setInfo('')
    const creds = { email: email.trim(), password }
    if (mode === 'reset') {
      // Le lien revient sur cette même page ; l'app le lit au lancement (lib/launch.ts)
      const { error } = await supabase.auth.resetPasswordForEmail(creds.email, { redirectTo: window.location.origin + window.location.pathname })
      if (error) setError(error.message.includes('rate') ? 'Trop de demandes : réessaie dans une heure.' : error.message)
      else setInfo('Si un compte existe pour cette adresse, un e-mail arrive dans quelques minutes (regarde aussi les spams). Ouvre son lien pour choisir un nouveau mot de passe.')
    } else {
      const { error } = await supabase.auth.signInWithPassword(creds)
      if (error) setError(error.message === 'Invalid login credentials' ? 'E-mail ou mot de passe incorrect.' : error.message)
    }
    setBusy(false)
  }

  return (
    <main className="center-page">
      <div className="brand-mark" aria-hidden><CookingPot size={38} strokeWidth={1.8} /></div>
      <h1>Recettes &amp; Menus</h1>
      {mode === 'reset' ? (
        <p className="muted" style={{ margin: 0 }}>Indique ton e-mail : tu recevras un lien pour choisir un nouveau mot de passe.</p>
      ) : (
        <p className="muted" style={{ margin: 0 }}>Accès sur invitation : ouvre le lien reçu pour choisir ton mot de passe.</p>
      )}
      <form onSubmit={submit} className="stack">
        <label className="field">
          <span>E-mail</span>
          <input type="email" required autoComplete="email" inputMode="email"
            value={email} onChange={(e) => setEmail(e.target.value)} placeholder="prenom@exemple.fr" />
        </label>
        {mode !== 'reset' && <label className="field">
          <span>Mot de passe</span>
          <input type="password" required autoComplete="current-password"
            value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>}
        <button className="btn primary" disabled={busy}>
          {busy ? '…' : mode === 'signin' ? 'Se connecter' : 'Envoyer le lien'}
        </button>
      </form>
      {mode === 'signin' && <button className="btn ghost small-btn" style={{ alignSelf: 'center' }} onClick={() => { setMode('reset'); setError(''); setInfo('') }}>Mot de passe oublié ?</button>}
      {mode === 'reset' && <button className="btn ghost small-btn" style={{ alignSelf: 'center' }} onClick={() => { setMode('signin'); setError(''); setInfo('') }}>Retour à la connexion</button>}
      {error && <p className="error" role="alert">{error}</p>}
      {info && <p className="muted" role="status">{info}</p>}
    </main>
  )
}
