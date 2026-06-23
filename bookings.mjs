// bookings.mjs — utilitaire : liste les reservations a venir (reutilise la session).
// Usage : node bookings.mjs
import { chromium } from 'playwright';
import path from 'node:path';

const STATE = process.env.STATE_PATH || path.resolve('session', 'storageState.json');
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ storageState: STATE });
let bearer = null;
context.on('request', (r) => { try { const h = r.headers(); if (h['authorization'] && /workplaceone\/api/.test(r.url())) bearer = h['authorization']; } catch {} });
const page = await context.newPage();
await page.goto('https://members.wework.com/workplaceone/content2/bookings/desks', { waitUntil: 'domcontentloaded' }).catch(() => {});
for (let i = 0; i < 30 && !bearer; i++) await page.waitForTimeout(500);
const res = await page.evaluate(async (bearer) => {
  const r = await fetch('https://members.wework.com/workplaceone/api/common-booking/get-app-upcoming-bookings?isPastBooking=false&platFormType=1&startDate=&endDate=', { headers: { Authorization: bearer }, credentials: 'include' });
  return { status: r.status, text: await r.text() };
}, bearer);
let data = []; try { data = JSON.parse(res.text); } catch {}
console.log(`Reservations a venir (HTTP ${res.status}) :`);
for (const x of (Array.isArray(data) ? data : [])) {
  if (x.isCancelled) continue;
  console.log(`  ${x.startDate?.slice(0, 10)}  ·  ${x.location?.name}  ·  resa #${x.bookingId}  ·  ${x.spaceName}`);
}
await browser.close();
