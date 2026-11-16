// watch.mjs — LE ROBOT (multi-cibles).
// Garde un navigateur sans interface connecte a WeWork (session reutilisee), verifie
// toutes les 2 min la dispo de hot desks dans UN OU PLUSIEURS batiments, et reserve des
// qu'une place se libere. Notifie Slack. Tourne en service systemd sur le VPS.
//
// Cibles : liste "batiment + dates" (WEWORK_TARGETS). Chaque cible est surveillee en
// parallele. Rechargement a chaud : le .env est relu a chaque cycle (un agent edite le
// .env, sans redemarrage ni sudo).
//
// Securite : DRY_RUN=true => detecte + previent, ne reserve PAS. Garde-fous en reel :
//   (a) saute les jours deja reserves (API) ; (b) ne reserve QUE si le devis = 0 credit.

import { chromium } from 'playwright';
import { writeFile, readFile, mkdir, unlink } from 'node:fs/promises';
import { existsSync, readFileSync as readSync } from 'node:fs';
import path from 'node:path';

// Logs immediats sous systemd (sinon Node les met en tampon).
for (const s of [process.stdout, process.stderr]) { try { s._handle?.setBlocking?.(true); } catch {} }

// ---------- .env (compatible Node 18 du VPS / Node 24 local) ----------
try {
  for (const line of readSync(path.resolve('.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch {}

// Parse la liste des cibles. Format : "Nom|uuid|2026-06-24,2026-06-25 ; Nom2|uuid2|rolling:21"
// (cibles separees par ';', champs par '|', dates par ','). datespec "rolling:N" = fenetre glissante.
// Repli : si WEWORK_TARGETS vide, une seule cible depuis WEWORK_LOCATION_UUID / WEWORK_DATES / WEWORK_ROLLING_DAYS.
function parseTargets(env) {
  const raw = (env.WEWORK_TARGETS || '').trim();
  if (raw) {
    return raw.split(';').map((s) => s.trim()).filter(Boolean).map((seg) => {
      const [name, uuid, spec = ''] = seg.split('|').map((x) => (x || '').trim());
      const t = { name: name || uuid, uuid, dates: [], rollingDays: 0 };
      const m = spec.match(/^rolling:(\d+)$/i);
      if (m) t.rollingDays = Number(m[1]);
      else t.dates = spec.split(',').map((x) => x.trim()).filter(Boolean);
      return t;
    }).filter((t) => t.uuid);
  }
  return [{
    name: env.WEWORK_LOCATION_NAME || env.WEWORK_LOCATION_UUID || '33 Rue la Fayette',
    uuid: env.WEWORK_LOCATION_UUID || '3e18355f-a805-4732-a8fd-30f206492a5d',
    dates: (env.WEWORK_DATES || '').split(',').map((s) => s.trim()).filter(Boolean),
    rollingDays: Number(env.WEWORK_ROLLING_DAYS || 0),
  }];
}

const CFG = {
  targets: parseTargets(process.env),
  skipWeekends: String(process.env.WEWORK_SKIP_WEEKENDS ?? 'true').toLowerCase() !== 'false',
  maxAheadDays: 30, // plafond WeWork
  pollSeconds: Number(process.env.POLL_INTERVAL_SECONDS || 120),
  heartbeatHours: Number(process.env.HEARTBEAT_HOURS || 0),
  slackWebhook: process.env.SLACK_WEBHOOK_URL || '',
  dryRun: String(process.env.DRY_RUN ?? 'true').toLowerCase() !== 'false',
  headless: String(process.env.HEADLESS ?? 'true').toLowerCase() !== 'false',
  statePath: process.env.STATE_PATH || path.resolve('session', 'storageState.json'),
  bookedPath: path.resolve('session', 'booked.json'),
  allDoneFlagPath: path.resolve('session', 'all-done.flag'),
};

// Recharge a chaud les reglages pilotables depuis .env (sans redemarrage).
function reloadConfig() {
  try {
    const env = {};
    for (const line of readSync(path.resolve('.env'), 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
      if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
    CFG.targets = parseTargets(env);
    CFG.skipWeekends = String(env.WEWORK_SKIP_WEEKENDS ?? 'true').toLowerCase() !== 'false';
    CFG.dryRun = String(env.DRY_RUN ?? 'true').toLowerCase() !== 'false';
  } catch {}
}
function configSig() { return JSON.stringify([CFG.targets, CFG.skipWeekends, CFG.dryRun]); }
function targetsText() {
  return CFG.targets.map((t) => `${t.name} (${t.rollingDays ? `+${t.rollingDays} j` : (t.dates.map(frDateShort).join(', ') || '—')})`).join(' ; ');
}

const ts = () => new Date().toISOString();
const log = (...a) => console.log(`[${ts()}]`, ...a);

async function slack(text) {
  if (!CFG.slackWebhook) { log('SLACK (non configure):', text); return; }
  try {
    await fetch(CFG.slackWebhook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }) });
  } catch (e) { log('Slack POST a echoue:', e.message); }
}

// Libelle lisible : "33 Rue la Fayette (75009 Paris)" (le nom porte deja la rue).
function locLabel(loc, fallback) {
  if (!loc) return fallback || '';
  const a = loc.address || {};
  const cz = [a.zip, a.city].filter(Boolean).join(' ');
  return cz ? `${loc.name} (${cz})` : (loc.name || fallback || '');
}

// ---------- Fuseau Paris ----------
function offsetMinutes(dateUTC, timeZone = 'Europe/Paris') {
  const dtf = new Intl.DateTimeFormat('en-US', { timeZone, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const p = dtf.formatToParts(dateUTC).reduce((a, x) => ((a[x.type] = x.value), a), {});
  const asUTC = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUTC - dateUTC.getTime()) / 60000);
}
function localToUTC(dateStr, hh, mm) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const off = offsetMinutes(new Date(Date.UTC(y, m - 1, d, 12, 0, 0)));
  return new Date(Date.UTC(y, m - 1, d, hh, mm, 0) - off * 60000);
}
function offsetIso(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const off = offsetMinutes(new Date(Date.UTC(y, m - 1, d, 12)));
  const sign = off >= 0 ? '+' : '-'; const a = Math.abs(off);
  return `${sign}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
}
const ORD = (n) => (n % 10 === 1 && n % 100 !== 11 ? 'st' : n % 10 === 2 && n % 100 !== 12 ? 'nd' : n % 10 === 3 && n % 100 !== 13 ? 'rd' : 'th');
function dayFormatted(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12));
  return `${dt.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' })}, ${dt.toLocaleDateString('en-US', { month: 'long', timeZone: 'UTC' })} ${d}${ORD(d)}`;
}

// ---------- Dates ----------
function fmtParis(date) { return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date); }
function todayParis() { return fmtParis(new Date()); }
function parisDateOfISO(iso) { try { return fmtParis(new Date(iso)); } catch { return null; } }
function weekdayOf(dateStr) { const [y, m, d] = dateStr.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d, 12)).getUTCDay(); }
function addDays(dateStr, n) { const [y, m, d] = dateStr.split('-').map(Number); const dt = new Date(Date.UTC(y, m - 1, d, 12)); dt.setUTCDate(dt.getUTCDate() + n); return fmtParis(dt); }
function frDate(dateStr) { const [y, m, d] = dateStr.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }); }
function frDateShort(dateStr) { const [y, m, d] = dateStr.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', timeZone: 'UTC' }); }

// Dates effectives d'une cible (explicites + fenetre glissante), bornees aujourd'hui..+30j.
function targetDates(t) {
  const today = todayParis();
  const maxDate = addDays(today, CFG.maxAheadDays);
  const set = new Set();
  for (const d of t.dates) if (d >= today && d <= maxDate) set.add(d);
  if (t.rollingDays > 0) {
    for (let i = 0; i <= Math.min(t.rollingDays, CFG.maxAheadDays); i++) {
      const d = addDays(today, i);
      if (CFG.skipWeekends && (weekdayOf(d) === 0 || weekdayOf(d) === 6)) continue;
      set.add(d);
    }
  }
  return [...set].sort();
}

// Un statut "terminal" = plus rien a surveiller pour ce jour (reserve, deja reserve, ignore).
function isDone(s) { return s === 'réservé ✓' || s === 'déjà réservé ✓' || s === 'ignoré (payant)' || s === '[test] place vue'; }

// ---------- API WeWork ----------
function getSpacesUrl(dateStr, uuid) {
  const p = new URLSearchParams({
    locationUUIDs: uuid, closestCity: '', userLatitude: '48.8617365', userLongitude: '2.3591426',
    boundnwLat: '49.20', boundnwLng: '1.80', boundseLat: '48.50', boundseLng: '2.80',
    type: '0', offset: '0', limit: '500', roomTypeFilter: '', date: dateStr, duration: '0',
    locationOffset: '+02:00', isWeb: 'false', capacity: '0', endDate: '', locationType: '0', isFromWp: 'false', platFormType: '1',
  });
  return `https://members.wework.com/workplaceone/api/spaces/get-spaces?${p}`;
}

// Corps de reservation (reproduit l'appel capture). Batiment = ws.location.uuid.
function bookingBody(ws, dateStr) {
  const loc = ws.location || {}; const addr = loc.address || {};
  const start = localToUTC(dateStr, 6, 0).toISOString().replace('.000', '');
  const end = localToUTC(dateStr, 23, 59).toISOString().replace('.000', '');
  const offIso = offsetIso(dateStr);
  const notes = { locationAddress: addr.line1 || loc.name, locationCity: addr.city || '', locationState: addr.state || '', locationCountry: addr.country || '', locationName: loc.name };
  return {
    ApplicationType: 'WorkplaceOne', SpaceType: 4, ReservationID: '', TriggerCalendarEvent: true,
    Notes: notes,
    MailData: {
      dayFormatted: dayFormatted(dateStr), startTimeFormatted: '06:00 AM', endTimeFormatted: '23:59 PM',
      locationAddress: addr.line1 || loc.name, creditsUsed: '0', Capacity: '1', TimezoneUsed: `GMT ${offIso}`, TimezoneIana: 'Europe/Paris',
      startDateTime: `${dateStr} 06:00`, endDateTime: `${dateStr} 23:59`, locationName: loc.name, locationCity: addr.city || '', locationCountry: addr.country || '', locationState: addr.state || '',
    },
    LocationType: 2, UTCOffset: offIso, Currency: 'com.wework.credits', SpaceTypeID: 0, CreditCharged: 0,
    LocationID: loc.uuid, SpaceID: String(ws.reservable?.KubeId || ''), WeWorkSpaceID: ws.uuid,
    StartTime: start, EndTime: end, PlatFormTypeEnum: 1,
  };
}

async function loadBooked() { try { return new Set(JSON.parse(await readFile(CFG.bookedPath, 'utf8'))); } catch { return new Set(); } }
async function saveBooked(set) { await mkdir(path.dirname(CFG.bookedPath), { recursive: true }); await writeFile(CFG.bookedPath, JSON.stringify([...set])); }

// Persistance du flag "tout est reserve, en veille" pour survivre aux restarts systemd (RuntimeMaxSec=6h).
// Sans ca, le robot redit "surveillance active" + "Tout est reserve" a chaque restart.
function loadAllDoneFlag() { return existsSync(CFG.allDoneFlagPath); }
async function saveAllDoneFlag(val) {
  await mkdir(path.dirname(CFG.allDoneFlagPath), { recursive: true });
  if (val) await writeFile(CFG.allDoneFlagPath, new Date().toISOString());
  else { try { await unlink(CFG.allDoneFlagPath); } catch {} }
}

// ---------- Main ----------
let latestBearer = null;
let browserRef = null;

async function shutdown(sig) { log(`Arret (${sig})…`); try { await browserRef?.close(); } catch {} process.exit(0); }
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

async function main() {
  if (!existsSync(CFG.statePath)) { log(`❌ Session introuvable a ${CFG.statePath}.`); process.exit(1); }
  if (!CFG.targets.length) { log('⚠️  Aucune cible (WEWORK_TARGETS / WEWORK_LOCATION_UUID).'); process.exit(1); }

  const booked = await loadBooked();
  const browser = await chromium.launch({ headless: CFG.headless });
  browserRef = browser;
  const context = await browser.newContext({ storageState: CFG.statePath });
  context.on('request', (req) => { try { const h = req.headers(); if (h['authorization'] && /workplaceone\/api/.test(req.url())) latestBearer = h['authorization']; } catch {} });
  const page = await context.newPage();

  async function refreshSession(reason) {
    log(`Rechargement de la session (${reason})…`);
    latestBearer = null;
    await page.goto('https://members.wework.com/workplaceone/content2/bookings/desks', { waitUntil: 'domcontentloaded' }).catch(() => {});
    for (let i = 0; i < 30 && !latestBearer; i++) await page.waitForTimeout(500);
    // N'ecrire la session sur disque que si elle est vivante : une session morte
    // ecraserait celle qu'on vient de recapturer depuis le Mac.
    if (latestBearer) await context.storageState({ path: CFG.statePath }).catch(() => {});
    else log('⚠️  Session expiree : fichier de session laisse intact (a recapturer).');
  }

  async function apiFetch(url, { method = 'GET', body = null } = {}) {
    if (!latestBearer) await refreshSession('jeton manquant');
    return page.evaluate(async ({ url, method, body, bearer }) => {
      const r = await fetch(url, { method, headers: { Authorization: bearer, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, credentials: 'include' });
      return { status: r.status, text: await r.text() };
    }, { url, method, body, bearer: latestBearer });
  }

  async function getWorkspace(dateStr, uuid) {
    let res = await apiFetch(getSpacesUrl(dateStr, uuid));
    if (res.status === 401) { await refreshSession('401'); res = await apiFetch(getSpacesUrl(dateStr, uuid)); }
    if (res.status !== 200) { log(`get-spaces ${dateStr}/${uuid}: HTTP ${res.status}`); return null; }
    let data; try { data = JSON.parse(res.text); } catch { return null; }
    const list = data?.getSharedWorkspaces?.workspaces || [];
    return list.find((w) => w.location?.uuid === uuid) || null;
  }

  // Jours deja reserves (toutes cibles) -> cles "uuidBatiment|date".
  async function getBookedKeys() {
    const url = 'https://members.wework.com/workplaceone/api/common-booking/get-app-upcoming-bookings?isPastBooking=false&platFormType=1&startDate=&endDate=';
    let res = await apiFetch(url);
    if (res.status === 401) { await refreshSession('401'); res = await apiFetch(url); }
    if (res.status !== 200) return null;
    let data; try { data = JSON.parse(res.text); } catch { return null; }
    const set = new Set();
    for (const b of (Array.isArray(data) ? data : [])) {
      if (b.isCancelled) continue;
      const d = parisDateOfISO(b.startDate);
      if (b.location?.id && d) set.add(`${b.location.id}|${d}`);
    }
    return set;
  }

  // Reserve avec garde-fou 0 credit.
  async function book(ws, dateStr) {
    const body = bookingBody(ws, dateStr);
    const q = await apiFetch('https://members.wework.com/workplaceone/api/common-booking/quote', { method: 'POST', body });
    let quote = null; try { quote = JSON.parse(q.text); } catch {}
    if (q.status !== 200 || !quote) return { ok: false, reason: 'devis KO', status: q.status, text: (q.text || '').slice(0, 200) };
    const amount = Number(quote.grandTotal?.amount ?? 0);
    const credits = Number(quote.grandTotal?.creditCharged ?? 0);
    log(`quote ${dateStr}: amount=${amount} creditCharged=${credits}`);
    if (amount !== 0 || credits !== 0) return { ok: false, reason: 'cout', cost: amount || credits };
    const r = await apiFetch('https://members.wework.com/workplaceone/api/common-booking/', { method: 'POST', body });
    let parsed = null; try { parsed = JSON.parse(r.text); } catch {}
    if (r.status === 200 && parsed?.BookingStatus === 'BookingSuccess') return { ok: true, reservationId: parsed.ReservationID };
    return { ok: false, reason: 'reservation KO', status: r.status, text: (r.text || '').slice(0, 300) };
  }

  await refreshSession('demarrage');
  log('Bearer capture:', latestBearer ? 'oui' : 'NON', '| cibles:', targetsText());

  const statusByKey = {};
  const lastLabel = {};
  let consecutiveErrors = 0;
  let lastSig = configSig();
  // Charge depuis disque : si on etait "en veille" avant le restart, on le reste (pas de re-notif).
  let allDoneNotified = loadAllDoneFlag();

  async function cycle() {
    reloadConfig();
    const sig = configSig();
    const configChanged = sig !== lastSig;
    if (configChanged) { lastSig = sig; allDoneNotified = false; await saveAllDoneFlag(false); }

    let bookedThisCycle = 0;
    const mine = await getBookedKeys(); // Set "uuid|date" ou null
    for (const t of CFG.targets) {
      for (const dateStr of targetDates(t)) {
        const key = `${t.uuid}|${dateStr}`;
        if (booked.has(key)) { statusByKey[key] = 'réservé ✓'; continue; }
        if (mine && mine.has(key)) { statusByKey[key] = 'déjà réservé ✓'; continue; }
        const ws = await getWorkspace(dateStr, t.uuid);
        if (!ws) { consecutiveErrors++; if (consecutiveErrors === 5) await slack('⚠️ *wework-seat* — 5 échecs de lecture d’affilée. La session a peut-être expiré, à vérifier.'); continue; }
        consecutiveErrors = 0;
        const avail = ws.seat?.available ?? 0;
        const total = ws.seat?.total ?? 0;
        const lbl = locLabel(ws.location, t.name); lastLabel[t.uuid] = lbl;
        log(`${dateStr} @ ${ws.location?.name}: ${avail}/${total} dispo`);
        if (avail <= 0) { statusByKey[key] = 'complet, en attente'; continue; }
        statusByKey[key] = `${avail} place(s) libre(s)`;
        if (CFG.dryRun) {
          await slack(`🟢 *[test]* place libre le *${frDate(dateStr)}* — ${lbl} (${avail} dispo). En réel, j'aurais réservé.`);
          booked.add(key); await saveBooked(booked); statusByKey[key] = '[test] place vue';
          bookedThisCycle++;
          continue;
        }
        log(`Place dispo le ${dateStr} @ ${t.name} → reservation…`);
        const out = await book(ws, dateStr);
        if (out.ok) {
          booked.add(key); await saveBooked(booked); statusByKey[key] = 'réservé ✓';
          await slack(`✅ *Réservé* — hot desk le *${frDate(dateStr)}*\n${lbl} · réservation n°${out.reservationId}\nAnnulation gratuite jusqu'à 24 h avant.`);
          bookedThisCycle++;
        } else if (out.reason === 'cout') {
          booked.add(key); await saveBooked(booked); statusByKey[key] = 'ignoré (payant)';
          await slack(`⏭️ *${frDate(dateStr)}* — ${lbl} : réservation ignorée.\nLe devis n'est pas gratuit (coût ${out.cost}). Tu as peut-être déjà une place ce jour-là. Rien n'a été réservé.`);
        } else {
          statusByKey[key] = 'échec';
          await slack(`⚠️ Échec de réservation le *${frDate(dateStr)}* — ${lbl} (${out.reason}${out.status ? ' HTTP ' + out.status : ''}). ${out.text || ''}`);
        }
      }
    }

    // Accuse de reception du changement de .env, UNIQUEMENT s'il reste des dates en attente
    // (sinon les ✅ Reserve qui viennent d'etre envoyes suffisent — pas la peine de doubler).
    if (configChanged && bookedThisCycle === 0) {
      const pending = CFG.targets.map((t) => {
        const dates = targetDates(t).filter((d) => !isDone(statusByKey[`${t.uuid}|${d}`]));
        return dates.length ? `*${t.name}* : ${dates.map(frDateShort).join(', ')}` : null;
      }).filter(Boolean);
      if (pending.length) {
        await slack(`📥 *Nouvelles dates en surveillance*${CFG.dryRun ? ' _(mode test)_' : ''}\n${pending.join('\n')}\nJe réserve dès qu'une place se libère.`);
      }
    }
  }

  async function heartbeat() {
    const lines = [];
    let doneCount = 0, pendingCount = 0;
    for (const t of CFG.targets) {
      const dates = targetDates(t);
      const pend = dates.filter((d) => !isDone(statusByKey[`${t.uuid}|${d}`]));
      doneCount += dates.length - pend.length;
      pendingCount += pend.length;
      if (!pend.length) continue;
      lines.push(`*${lastLabel[t.uuid] || t.name}*`);
      for (const d of pend) lines.push(`• ${frDateShort(d)} : ${statusByKey[`${t.uuid}|${d}`] || 'à vérifier'}`);
    }
    if (pendingCount === 0) {
      // Plus rien a surveiller : un seul message "en veille", puis silence (flag persiste sur disque).
      if (!allDoneNotified && doneCount > 0) {
        allDoneNotified = true;
        await saveAllDoneFlag(true);
        await slack('✅ *Tout est réservé* — plus rien en attente. Je me mets en veille (donne-moi de nouvelles dates pour relancer une surveillance).');
      }
      return;
    }
    if (allDoneNotified) { allDoneNotified = false; await saveAllDoneFlag(false); }
    const suffix = doneCount > 0 ? `\n_(+ ${doneCount} déjà réservé${doneCount > 1 ? 's' : ''})_` : '';
    await slack(`🔄 *Toujours en surveillance*\n${lines.join('\n')}${suffix}`);
  }

  await cycle();

  // Annonce "surveillance active" UNIQUEMENT s'il reste des dates a surveiller apres le premier cycle.
  // (Sinon on spam a chaque restart systemd alors que tout est deja reserve.)
  let bootPending = 0;
  for (const t of CFG.targets) for (const d of targetDates(t)) if (!isDone(statusByKey[`${t.uuid}|${d}`])) bootPending++;
  if (bootPending > 0) {
    const startDesc = CFG.targets.map((t) => `• *${t.name}* : ${t.rollingDays ? `aujourd'hui → +${t.rollingDays} j${CFG.skipWeekends ? ' (jours ouvrés)' : ''}` : (t.dates.map(frDateShort).join(', ') || '—')}`).join('\n');
    await slack(`🔍 *wework-seat — surveillance active*${CFG.dryRun ? ' _(mode test : je préviens, je ne réserve pas)_' : ''}\n${startDesc}\nJe réserve automatiquement dès qu'une place se libère · contrôle toutes les ${Math.round(CFG.pollSeconds / 60)} min.`);
  } else {
    log('Demarrage silencieux : rien a surveiller (toutes les cibles sont deja reservees ou ignorees).');
  }

  if (String(process.env.RUN_ONCE).toLowerCase() === 'true') { log('RUN_ONCE → fin.'); await browser.close(); process.exit(0); }
  setInterval(() => { cycle().catch((e) => log('cycle error:', e.message)); }, CFG.pollSeconds * 1000);
  setInterval(() => { refreshSession('refresh periodique').catch(() => {}); }, 25 * 60 * 1000);
  if (CFG.heartbeatHours > 0) setInterval(() => { heartbeat().catch(() => {}); }, CFG.heartbeatHours * 3600 * 1000);
}

main().catch((e) => { log('FATAL', e); process.exit(1); });
