// Invitation (l'inscription libre est fermée) : crée le compte s'il n'existe pas, l'ajoute à un foyer si demandé,
// et génère un lien de connexion à transmettre soi-même (valable 24 h, utilisable une fois).
// En ouvrant le lien, la personne arrive dans l'app sur l'écran « Choisis ton mot de passe ».
//
// Usage (depuis le dossier recettes) :
//   node supabase/invite.mjs prenom.nom@exemple.fr Prénom [CODE_FOYER] [--alex]
//   - CODE_FOYER : code d'invitation du foyer à rejoindre (Réglages de l'app). Sans code, la personne crée
//     son propre foyer à la première connexion.
//   - --alex : sur l'instance d'Alexandre (projet Alex.Bichon) au lieu de la tienne.
// Le lien est écrit dans .secrets/lien-<nom>.txt.
// Clés : .secrets/keys.json ({ anon, service }) ; pour --alex : ../vins/.secrets/alex-keys.json.
import { randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const INSTANCES = {
  eric: { url: 'https://teisvwgvxlnwdrerjwgh.supabase.co', keys: `${root}.secrets/keys.json`, app: 'https://eriiicoinen.github.io/recettes/' },
  alex: { url: 'https://qdoqpkfcqeprulmbquzh.supabase.co', keys: `${root}../vins/.secrets/alex-keys.json`, app: 'https://eriiicoinen.github.io/recettes-alex/' },
}
const args = process.argv.slice(2)
const inst = INSTANCES[args.includes('--alex') ? 'alex' : 'eric']
const [email, displayName, code] = args.filter((a) => !a.startsWith('--'))
if (!email || !displayName) {
  console.error('Usage : node supabase/invite.mjs e-mail Prénom [CODE_FOYER] [--alex]')
  process.exit(1)
}

const { createClient } = await import(new URL('../app/node_modules/@supabase/supabase-js/dist/index.mjs', import.meta.url).href)
const keys = JSON.parse(readFileSync(inst.keys, 'utf8'))
const admin = createClient(inst.url, keys.service, { auth: { persistSession: false } })

// Compte
const { data: list, error: le } = await admin.auth.admin.listUsers({ perPage: 1000 })
if (le) throw le
let user = list.users.find((u) => u.email?.toLowerCase() === email.toLowerCase())
if (!user) {
  // Mot de passe aléatoire jamais communiqué : la personne choisit le sien en suivant le lien
  const { data, error } = await admin.auth.admin.createUser({ email, password: randomBytes(24).toString('base64url'), email_confirm: true })
  if (error) throw error
  user = data.user
  console.log('compte créé')
} else console.log('compte déjà existant')

// Foyer
if (code) {
  const { data: h, error } = await admin.from('households').select('id, name').eq('invite_code', code.trim().toUpperCase()).maybeSingle()
  if (error) throw error
  if (!h) { console.error(`Aucun foyer avec le code ${code}`); process.exit(1) }
  const { error: me } = await admin.from('household_members')
    .upsert({ household_id: h.id, user_id: user.id, display_name: displayName }, { onConflict: 'household_id,user_id', ignoreDuplicates: true })
  if (me) throw me
  console.log(`membre du foyer « ${h.name} »`)
}

// Lien
const { data, error } = await admin.auth.admin.generateLink({ type: 'recovery', email, options: { redirectTo: inst.app } })
if (error) throw error
const file = `${root}.secrets/lien-${email.split('@')[0]}.txt`
writeFileSync(file, data.properties.action_link + '\n')
console.log(`lien enregistré dans ${file} (valable 24 h, utilisable une fois)`)
