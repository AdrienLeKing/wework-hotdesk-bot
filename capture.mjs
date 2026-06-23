// capture.mjs — ETAPE 1 : reconnaissance (a lancer sur le Mac, navigateur VISIBLE).
//
// But : tu te connectes a la main a WeWork et tu vas sur la page de reservation
// des "hot desks" du batiment voulu. Pendant ce temps, le script enregistre :
//   - recon/storageState.json : ta session connectee (reutilisable par le robot)
//   - recon/page.html         : le HTML de la page (pour voir comment elle est faite)
//   - recon/page.png          : une capture d'ecran
//   - recon/network.jsonl     : les appels reseau "donnees" de la page
//
// L'objectif du network.jsonl : reperer s'il existe une API propre (dispo + reservation)
// qu'on pourrait appeler directement, sans navigateur, ce qui simplifierait beaucoup
// le deploiement sur le VPS.
//
// ATTENTION : tout le dossier recon/ contient ta session et tes jetons d'acces.
// Il est ignore par git. Ne le partage pas brut.

import { chromium } from 'playwright';
import { mkdir, writeFile, appendFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const RECON = path.resolve('recon');
const STATE = path.join(RECON, 'storageState.json');
const NET = path.join(RECON, 'network.jsonl');

await mkdir(RECON, { recursive: true });

const browser = await chromium.launch({ headless: false });
// Si une session a deja ete capturee, on la reutilise (evite de se reconnecter).
const context = await browser.newContext(
  existsSync(STATE) ? { storageState: STATE } : {},
);
const page = await context.newPage();

// On ne garde que les appels "donnees" (XHR/fetch + documents) vers WeWork / Auth0 / API,
// pas les images ni le CSS. C'est ce qui revele une eventuelle API propre.
const INTERESTING = /wework\.com|auth0|amazonaws|cloudfront|graphql|\bapi\b/i;
function isData(req) {
  const t = req.resourceType();
  return (t === 'xhr' || t === 'fetch' || t === 'document') && INTERESTING.test(req.url());
}

context.on('response', async (res) => {
  const req = res.request();
  if (!isData(req)) return;
  let responseBody = null;
  const ct = res.headers()['content-type'] || '';
  if (ct.includes('application/json')) {
    try { responseBody = (await res.text()).slice(0, 20000); } catch {}
  }
  let requestBody = null;
  try { requestBody = req.postData(); } catch {}
  const row = {
    method: req.method(),
    url: req.url(),
    status: res.status(),
    requestBody: requestBody ? String(requestBody).slice(0, 4000) : null,
    responseBody,
  };
  await appendFile(NET, JSON.stringify(row) + '\n').catch(() => {});
});

await page
  .goto('https://members.wework.com', { waitUntil: 'domcontentloaded' })
  .catch(() => {});

console.log(`
────────────────────────────────────────────────────────
  RECONNAISSANCE WEWORK
  1) Connecte-toi dans la fenetre Chromium qui vient de s'ouvrir.
  2) Va sur la reservation de "hot desk" / espace partage du batiment voulu.
  3) Si possible, regarde une date COMPLETE (etat "indisponible") puis une date
     DISPONIBLE (pour voir le bouton de reservation) — clique meme jusqu'a l'ecran
     juste avant de confirmer, sans confirmer.
  4) Quand tu es sur la bonne page, reviens ici et appuie sur ENTREE.
────────────────────────────────────────────────────────
`);

await new Promise((resolve) => {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  rl.question('Appuie sur ENTREE quand tu es sur la page de reservation… ', () => {
    rl.close();
    resolve();
  });
});

await context.storageState({ path: STATE });
await writeFile(path.join(RECON, 'page.html'), await page.content());
await page.screenshot({ path: path.join(RECON, 'page.png'), fullPage: true }).catch(() => {});
await writeFile(path.join(RECON, 'url.txt'), page.url());

console.log(`
✅ Capture terminee. Fichiers dans recon/ : storageState.json, page.html, page.png, network.jsonl, url.txt
   Dis-le moi (Claude) et je lis ces fichiers pour ecrire le robot.
`);

await browser.close();
