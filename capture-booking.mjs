// capture-booking.mjs — ETAPE 1bis : capturer le PARCOURS DE RESERVATION.
//
// But : on a deja l'appel de disponibilite (get-spaces -> seat.available). Il manque
// les appels qui partent quand on RESERVE reellement un hot desk. Ce script reutilise
// ta session (pas de reconnexion) et enregistre tout le parcours :
//   - recon-booking/trace.zip   : trace Playwright (DOM + clics + reseau, rejouable)
//   - recon-booking/network.jsonl: appels reseau (avec entetes des appels API)
//   - recon-booking/steps/*      : capture d'ecran + HTML a chaque chargement
//
// CE QUE TU FAIS (c'est gratuit et annulable) :
//   1) Trouve un batiment + une date avec des places DISPONIBLES (essaie des dates
//      plus lointaines si tout est complet — la fenetre va jusqu'a 30 jours).
//   2) Reserve reellement un hot desk, va jusqu'a la confirmation.
//   3) ANNULE tout de suite la reservation (dans les 5 min = remboursement total).
//   4) Reviens au terminal et appuie sur ENTREE.
//
// Tout reste en local (dossier ignore par git), ne le partage pas brut.

import { chromium } from 'playwright';
import { mkdir, writeFile, appendFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const OUT = path.resolve('recon-booking');
const STEPS = path.join(OUT, 'steps');
const STATE_IN = path.resolve('recon', 'storageState.json'); // session capturee a l'etape 1
const NET = path.join(OUT, 'network.jsonl');

await mkdir(STEPS, { recursive: true });
await writeFile(NET, ''); // repart a vide a chaque run

if (!existsSync(STATE_IN)) {
  console.error('❌ recon/storageState.json introuvable — relance d’abord `npm run capture`.');
  process.exit(1);
}

const browser = await chromium.launch({ headless: false });
const context = await browser.newContext({ storageState: STATE_IN });
await context.tracing.start({ screenshots: true, snapshots: true, sources: true });
const page = await context.newPage();

const API = /workplaceone\/api|idp\.wework\.com|yardikube/i;
const SKIP = /segment\.io|mapbox|\.png|\.jpg|\.css|\.woff|cdn-cgi/i;

context.on('response', async (res) => {
  const req = res.request();
  const url = req.url();
  if (SKIP.test(url)) return;
  if (!API.test(url)) return;
  let responseBody = null;
  const ct = res.headers()['content-type'] || '';
  if (ct.includes('application/json')) {
    try { responseBody = (await res.text()).slice(0, 30000); } catch {}
  }
  let requestHeaders = null;
  try { requestHeaders = await req.allHeaders(); } catch {}
  let requestBody = null;
  try { requestBody = req.postData(); } catch {}
  const row = {
    method: req.method(),
    url,
    status: res.status(),
    requestHeaders, // contient l'eventuel jeton — reste local
    requestBody: requestBody ? String(requestBody).slice(0, 8000) : null,
    responseBody,
  };
  await appendFile(NET, JSON.stringify(row) + '\n').catch(() => {});
});

let n = 0;
async function snap(tag) {
  const i = String(++n).padStart(2, '0');
  const safe = (tag || 'load').replace(/[^a-z0-9]+/gi, '-').slice(0, 40);
  try {
    await page.screenshot({ path: path.join(STEPS, `${i}-${safe}.png`), fullPage: true });
    await writeFile(path.join(STEPS, `${i}-${safe}.html`), await page.content());
    await writeFile(path.join(STEPS, `${i}-${safe}.url.txt`), page.url());
  } catch {}
}
page.on('load', () => snap('load'));

await page
  .goto('https://members.wework.com/workplaceone/content2/bookings/desks', { waitUntil: 'domcontentloaded' })
  .catch(() => {});

console.log(`
────────────────────────────────────────────────────────
  CAPTURE DU PARCOURS DE RESERVATION (gratuit + annulable)
  1) Trouve un batiment + une date avec des places DISPONIBLES.
  2) Reserve un hot desk, va jusqu'a la confirmation.
  3) ANNULE tout de suite (dans les 5 min = rembourse).
  4) Reviens ici et appuie sur ENTREE.
────────────────────────────────────────────────────────
`);

await new Promise((resolve) => {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.question('Appuie sur ENTREE quand tu as reserve PUIS annule… ', () => { rl.close(); resolve(); });
});

await context.tracing.stop({ path: path.join(OUT, 'trace.zip') });
await context.storageState({ path: path.join(OUT, 'storageState.json') });
await snap('final');

console.log(`
✅ Capture du parcours terminee. Fichiers dans recon-booking/ (trace.zip, network.jsonl, steps/).
   Dis-le moi, je lis tout ca et j'ecris le robot.
`);

await browser.close();
