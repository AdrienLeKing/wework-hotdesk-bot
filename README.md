# wework-hotdesk-bot

Surveille un ou plusieurs bâtiments WeWork (hot desks / espaces partagés) toutes les
2 minutes et **réserve automatiquement** une place dès qu'elle se libère. Notifications
**Slack** à chaque étape (place trouvée, réservée, en veille).

Pensé pour les membres WeWork dont l'inventaire de bâtiments saturés rend la réservation
manuelle pénible : tu listes tes dates cibles dans un `.env`, le robot tourne en service
systemd et te prévient quand c'est dans la poche.

---

## Comment ça marche

Script **déterministe** (pas d'IA dans la boucle). Un Chromium headless (Playwright)
reste connecté à WeWork via une **session réutilisée** (`session/storageState.json`)
— ça passe Cloudflare et garde le jeton Auth0 frais. Chaque cycle :

1. Appelle l'API interne `get-spaces` du bâtiment et lit `seat.available`.
2. Si > 0 → appel `quote` (garde-fou : ne réserve que si le devis = **0 crédit**).
3. Si OK → `POST /common-booking/` → place réservée → notif Slack avec n° de résa.

Le bâtiment est identifié par son **UUID** (pas en "regardant" l'écran), donc 100%
robuste aux changements de design. Le robot saute tout seul les jours déjà réservés.

---

## Setup

### Prérequis
- Node 18+ (testé sur 20 / 24).
- Un compte WeWork actif avec un quota qui permet de réserver des hot desks gratuitement.
- (optionnel) Un webhook Slack pour les notifications.

### Installation

```bash
git clone https://github.com/AdrienLeKing/wework-hotdesk-bot.git
cd wework-hotdesk-bot
npm install
npx playwright install chromium
```

### 1. Capturer ta session WeWork (à faire sur ta machine, avec un écran)

Le robot a besoin d'une session connectée pour appeler l'API. Tu te connectes une
fois à la main, le script enregistre la session. Tu ne la rejoues plus.

```bash
npm run capture
```

Un Chromium s'ouvre :
1. Connecte-toi à WeWork normalement (MFA inclus si tu l'as).
2. Va sur la page de réservation des hot desks de ton bâtiment.
3. Reviens au terminal et appuie sur **ENTRÉE**.

→ La session est enregistrée dans `recon/storageState.json`. Déplace-la en
`session/storageState.json` (utilisé par le robot) :

```bash
mkdir -p session && cp recon/storageState.json session/storageState.json
```

La session reste valide plusieurs semaines. Quand elle expire (alerte ⚠️ sur Slack),
recommence cette étape et redéploie le fichier.

### 2. Configurer le `.env`

```bash
cp .env.example .env
$EDITOR .env
```

Variables essentielles :
- `WEWORK_TARGETS` : la liste des bâtiments + dates à surveiller (format détaillé plus bas).
- `SLACK_WEBHOOK_URL` : ton webhook Slack pour les notifs (optionnel mais recommandé).
- `DRY_RUN=true` au début (le robot détecte mais ne réserve PAS, idéal pour tester).
  Passe à `false` quand tu es confiant.

### 3. Lancer le robot

**En direct dans un terminal** (pratique pour debug) :
```bash
npm run watch
```

**En service systemd** (pour qu'il tourne en permanence sur un VPS) :
1. Édite `wework-seat.service` : remplace `YOUR_USER` et `/PATH/TO/wework-hotdesk-bot`
   par tes valeurs.
2. `sudo cp wework-seat.service /etc/systemd/system/`
3. `sudo systemctl daemon-reload && sudo systemctl enable --now wework-seat`
4. Logs en direct : `journalctl -u wework-seat -f`

---

## Configuration des cibles (`WEWORK_TARGETS`)

Format : `Nom|uuid|datespec` · plusieurs cibles séparées par ` ; ` · `datespec` =
dates `AAAA-MM-JJ` séparées par `,` **ou** `rolling:N` (fenêtre glissante de N jours).

| Demande | Exemple |
|---|---|
| Une date précise dans un bâtiment | `33 Rue la Fayette\|3e18355f-a805-4732-a8fd-30f206492a5d\|2026-08-04` |
| Plusieurs dates | `…\|3e18355f-…\|2026-08-04,2026-08-05` |
| Deux bâtiments en parallèle | `Trudaine\|068fe6d6-…\|2026-06-24 ; La Fayette\|3e18355f-…\|2026-06-25` |
| Fenêtre glissante 3 semaines, jours ouvrés | `La Fayette\|3e18355f-…\|rolling:21` + `WEWORK_SKIP_WEEKENDS=true` |

Le robot **relit `.env` à chaque cycle (~2 min)** : pour changer la cible, édite le `.env`
et c'est tout — pas de redémarrage nécessaire. Il confirme par un message Slack
🔧 « Configuration mise à jour ».

### Table des UUID de bâtiments (Paris)

| Bâtiment | UUID |
|---|---|
| 33 Rue la Fayette (75009) | `3e18355f-a805-4732-a8fd-30f206492a5d` |
| 37 Avenue Trudaine (75009) | `068fe6d6-9835-482f-816f-e7fb19b933c2` |
| 198 Avenue De France (75013) | `0ae6447f-dd91-4fb9-8e5a-a2c6430dd29b` |
| 4 Rue Jules Lefebvre (75009) | `d4d7774c-13ba-43cd-bf9c-db4481d11d4e` |
| 40 Rue du Colisée (75008) | `e7630f41-0bde-4aab-980a-ff29013eb82a` |
| 7 Rue De Madrid (75008) | `2f55e580-8200-445b-aa69-04f5c2acb152` |
| 8 Rue des Pirogues de Bercy (75012) | `6a75cd09-bacf-44fe-b15b-98164296d9d3` |
| Coeur Marais (75003) | `f999cd33-aea1-450b-a9c7-bdda22e45e62` |
| 20 Bis Rue La Fayette (75009) | `c4eadbda-8cf3-4439-aefc-29cde5fc9e25` |

Bâtiment absent ? Son UUID apparaît dans la réponse `get-spaces` de l'API quand tu
navigues dessus depuis ton compte — ouvre le devtools réseau pour le récupérer.

---

## Notifications Slack

- 🔍 **démarrage** — au lancement (uniquement s'il reste des dates à surveiller)
- 📥 **nouvelles dates en surveillance** — quand le `.env` a changé et qu'il reste au moins une date à attendre (silencieux si tout a été réservé immédiatement dans le même cycle — les ✅ Réservé suffisent)
- 🔄 **toujours en surveillance** — résumé périodique (`HEARTBEAT_HOURS`, défaut 1 h)
- ✅ **réservé** — une place a été réservée (avec n° de réservation)
- ⏭️ **ignorée** — le devis n'était pas gratuit (déjà une place ce jour-là ?)
- ✅ **tout est réservé** — plus rien en attente, le robot se met en veille (une seule fois)
- ⚠️ **alerte** — échec, ou session expirée à re-capturer

---

## Utilitaires

- `node bookings.mjs` — liste tes réservations WeWork à venir (utile pour vérifier).
- `npm run capture:booking` — capture le parcours complet de réservation (utile pour
  debug si l'API WeWork change).

---

## Garde-fous

- **Devis 0 crédit obligatoire** : le robot calcule un devis avant chaque réservation
  et n'enclenche QUE si c'est gratuit. Tu ne risques pas une dépense involontaire.
- **Sauter les jours déjà réservés** : interrogation de l'API `get-app-upcoming-bookings`
  pour éviter les doublons.
- **`DRY_RUN=true`** : mode test, détecte et notifie mais ne réserve pas.
- **Rate limit poli** : 1 cycle toutes les 2 min par défaut (`POLL_INTERVAL_SECONDS`).

---

## Fichiers

- `watch.mjs` — le robot (cycle de surveillance + réservation).
- `bookings.mjs` — liste les réservations à venir.
- `capture.mjs` / `capture-booking.mjs` — outils de capture de session/parcours.
- `wework-seat.service` — template systemd.
- `.env.example` — modèle de config.
- `session/`, `recon/`, `recon-booking/`, `.env` — **données sensibles, ignorées par git**.

---

## Sécurité & vie privée

- Pas d'identifiants en clair : seule la session capturée est utilisée.
- Aucun secret n'est envoyé ailleurs que vers les API WeWork (et Slack si tu configures un webhook).
- Le dossier `session/` contient ton jeton WeWork → **ne le partage jamais**.

---

## Avertissement

Cet outil utilise les API internes de WeWork (non documentées publiquement). Il
respecte le quota normal d'un membre (un seul hot desk à la fois, devis 0 crédit).
Tu l'utilises sous ta responsabilité — assure-toi que ton usage est compatible avec
les CGU de WeWork.

---

## Licence

MIT — voir [LICENSE](LICENSE).
