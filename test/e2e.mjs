// End-to-end checks against a MOCK (simulated) Gemini session plus local website fixtures.
// Run: npm test   (no Gemini key needed; uses Edge/Chrome with fake mic + camera)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { resolveVoice, buildSetup, ASSISTANT_VOICES } from '../server/gemini.js';
import { startFunction, startEdge, waitHttp } from './vercel-edge.mjs';

const dir = path.dirname(fileURLToPath(import.meta.url));
const tmp = path.join(dir, '.tmp');
fs.mkdirSync(tmp, { recursive: true });
const PORT = 3100, PORT_STRICT = 3101, PORT_FIX = 3150;

// fake microphone: 8 s of loud tone ("speech") then 6 s of silence, looped
function makeWav(file) {
  const rate = 16000, total = 14 * rate, buf = Buffer.alloc(44 + total * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + total * 2, 4); buf.write('WAVEfmt ', 8); buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(total * 2, 40);
  for (let i = 0; i < 8 * rate; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 220 * i) / rate) * 9000), 44 + i * 2);
  fs.writeFileSync(file, buf);
}
const wav = path.join(tmp, 'speech-pause.wav');
makeWav(wav);

const results = [];
function check(name, ok, detail = '') { results.push({ name, ok }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- website fixtures (served on loopback; the app only reads them because the TEST server sets the allow flag) ----------
const PAGES = {
  '/restaurant': `<html><head><title>Tbilisi Table</title><script type="application/ld+json">{"@type":"Restaurant","name":"Tbilisi Table","servesCuisine":"Georgian","openingHours":"Mo-Su 12:00-23:00"}</script></head><body><nav><a href="/menu">Menu</a> <a href="/contact">Contact</a> <a href="https://evil.example/menu">Offsite menu</a></nav><h1>Tbilisi Table</h1><p>Family restaurant in the old town serving Georgian classics since 2009. Open daily 12:00-23:00. Reservations are recommended on weekends. Vegetarian and gluten-free options are available, please ask your waiter about allergens.</p><footer>Hours: Mon-Sun 12:00 PM - 11:00 PM</footer></body></html>`,
  '/menu': `<html><head><title>Menu - Tbilisi Table</title></head><body><h1>Menu</h1><h2>Mains</h2><ul><li>Khachapuri Adjaruli - cheese bread with egg and butter 18 GEL</li><li>Khinkali (5 pieces) - beef and pork dumplings with black pepper 15 GEL</li><li>Mushrooms in a clay pot with sulguni cheese 22 GEL</li><li>Grilled trout with tkemali sauce 32 GEL</li><li>Pkhali platter - spinach, beetroot and walnut 16 GEL</li><li>Lobio in a clay pot with corn bread 14 GEL</li></ul><h2>Desserts</h2><ul><li>Churchkhela with walnuts 8 GEL</li><li>Honey cake 12 GEL</li></ul><p>All prices include VAT. Please tell us about any allergies before ordering.</p></body></html>`,
  '/contact': `<html><head><title>Contact</title></head><body><h1>Contact</h1><p>12 Old Town Street, Tbilisi. Phone +995 32 000 0000. Open every day from noon until late at night, kitchen closes at 22:30.</p></body></html>`,
  '/hotel': `<html><head><title>Hotel Aragvi Test</title></head><body><nav><a href="/rooms">Rooms and suites</a> <a href="/policies">Hotel policies</a></nav><h1>Hotel Aragvi Test</h1><p>A small boutique hotel in the center of the city with a garden terrace, a restaurant and free Wi-Fi in all rooms. Our friendly reception is open around the clock to help you with everything you need during your stay.</p></body></html>`,
  '/rooms': `<html><head><title>Rooms</title></head><body><h1>Rooms and suites</h1><ul><li>Standard Double Room - 22 m2, city view, queen bed, 180 GEL per night</li><li>Deluxe Suite - 45 m2, balcony, mountain view, king bed, 320 GEL per night</li><li>Family Room - two bedrooms, sleeps four, 260 GEL per night</li></ul><p>All rooms include air conditioning, a minibar and a private bathroom with a rain shower.</p></body></html>`,
  '/policies': `<html><head><title>Policies</title></head><body><h1>Hotel policies</h1><ul><li>Check-in from 14:00. Check-out until 12:00.</li><li>Breakfast is served 07:30-10:30 and costs 25 GEL per person.</li><li>Private parking costs 15 GEL per night, reservation required.</li><li>Pets are not allowed.</li><li>Free cancellation up to 48 hours before arrival.</li></ul></body></html>`,
  '/js-only': `<html><head><title>App</title></head><body><div id="app"></div><script>document.getElementById('app').textContent='loaded by script';</script></body></html>`,
  '/pdf-only': `<html><head><title>Menu</title></head><body><a href="/menu.pdf">Download our menu (PDF)</a></body></html>`,
};
const fixture = http.createServer((req, res) => {
  if (req.url === '/loop') { res.writeHead(302, { location: '/loop' }); return res.end(); }
  if (req.url === '/bin') { res.writeHead(200, { 'content-type': 'application/octet-stream' }); return res.end('abc'); }
  const body = PAGES[req.url.split('?')[0]];
  if (!body) { res.writeHead(404); return res.end('nope'); }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(body);
});
await new Promise((r) => fixture.listen(PORT_FIX, '127.0.0.1', r));

function startServer(port, args, env = {}) {
  const p = spawn(process.execPath, [path.join(dir, '..', 'server', 'index.js'), ...args], {
    env: { ...process.env, PORT: String(port), GEMINI_API_KEY: '', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  p.logs = '';
  p.stdout.on('data', (d) => (p.logs += d)); p.stderr.on('data', (d) => (p.logs += d));
  return p;
}
async function waitUp(port) {
  for (let i = 0; i < 50; i++) { try { const r = await fetch(`http://localhost:${port}/api/config`); if (r.ok) return; } catch {} await sleep(100); }
  throw new Error('server did not start');
}
const debug = async () => (await fetch(`http://localhost:${PORT}/api/debug`)).json();
const postSite = (port, url, kind = 'waiter') => fetch(`http://localhost:${port}/api/site/load`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url, kind }) }).then(async (r) => ({ status: r.status, ...(await r.json()) }));

const browser = await chromium.launch({
  channel: 'msedge', headless: true,
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${wav}`, '--autoplay-policy=no-user-gesture-required'],
});

async function newPage({ denyCamera = false, query = '', port = PORT } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1024, height: 900 } });
  const page = await ctx.newPage();
  page.sent = []; page.errors = [];
  page.on('pageerror', (e) => page.errors.push(String(e)));
  page.on('websocket', (ws) => ws.on('framesent', (f) => { try { page.sent.push({ t: Date.now(), ...JSON.parse(f.payload) }); } catch {} }));
  await page.addInitScript((deny) => {
    window.__tracks = [];
    const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (c) => {
      if (deny && c && c.video) throw new DOMException('Permission denied', 'NotAllowedError');
      const s = await orig(c); s.getTracks().forEach((t) => window.__tracks.push(t)); return s;
    };
  }, denyCamera);
  await page.goto(`http://localhost:${port}/${query}`);
  await page.waitForSelector('#char img');
  return page;
}
const state = (page) => page.evaluate(() => window.__practice.state());
const evs = (page) => page.evaluate(() => window.__practice.events);
const evNames = async (page) => (await evs(page)).map((e) => e.name);
const trackStates = (page) => page.evaluate(() => window.__tracks.map((t) => t.kind + ':' + t.readyState));
async function waitEvent(page, name, timeout = 45000, from = 0) {
  const t = Date.now();
  while (Date.now() - t < timeout) { if ((await evNames(page)).slice(from).includes(name)) return true; await sleep(100); }
  return false;
}
const waitLive = (page) => page.waitForFunction(() => window.__practice.state().live, null, { timeout: 10000 });
const FAST = '?timer=3&minSpeech=2000&pause=1200&dwell=800&answerPause=1500&answerTimeout=20000';

const assistDir = path.join(tmp, 'assistant'); fs.mkdirSync(path.join(assistDir, 'knowledge'), { recursive: true });
fs.writeFileSync(path.join(assistDir, 'knowledge', 'zz-e2e-test.md'), 'The VR lab opens at 9:15 and the robot is named Zorblax-7.');
const server = startServer(PORT, ['--mock'], { PRACTICE_ROOM_ALLOW_PRIVATE_URLS: '1', PRACTICE_ROOM_ASSISTANT_DIR: assistDir });
const strict = startServer(PORT_STRICT, [], { PRACTICE_ROOM_RATE_LIMIT: '500' }); // no key, no mock, no private-URL flag
try {
  await waitUp(PORT); await waitUp(PORT_STRICT);

  // ================= 1. six modes: switching + which fields are revealed =================
  {
    const page = await newPage();
    const expect = {
      lecturer: { title: 'Lecturer practice', visible: [] },
      waiter: { title: 'Waiter practice', visible: ['#g-site'] },
      hotel: { title: 'Hotel reception practice', visible: ['#g-site'] },
      interview: { title: 'Job interview practice', visible: ['#g-interview'] },
      sales: { title: 'Sales pitch practice', visible: ['#g-sales'] },
      custom: { title: 'Custom practice', visible: ['#g-custom'] },
    };
    const all = ['#g-site', '#g-interview', '#g-sales', '#g-custom'];
    let ok = true; const detail = [];
    check('six scenario tabs present', (await page.$$('.tab')).length === 6);
    for (const [mode, e] of Object.entries(expect)) {
      await page.click(`#tab-${mode}`);
      const title = await page.textContent('#title');
      const sel = await page.getAttribute(`#tab-${mode}`, 'aria-selected');
      const vis = [];
      for (const g of all) if (await page.isVisible(g)) vis.push(g);
      const extraVisible = await page.isVisible('#g-extra');
      const good = title === e.title && sel === 'true' && vis.join() === e.visible.join() && extraVisible;
      if (!good) { ok = false; detail.push(`${mode}: ${title} ${vis}`); }
    }
    check('each mode shows only its own fields; optional instructions available in all', ok, detail.join('; '));
    await page.click('#tab-custom');
    const labels = await page.$$eval('#g-custom label', (l) => l.map((x) => x.textContent.trim()));
    check('custom has situation / your role / AI role / practising', labels.join('|') === 'Situation|Your role|AI’s role|What do you want to practise?', labels.join('|'));
    check('default language is Georgian; English selectable', (await page.getAttribute('#langKa', 'aria-pressed')) === 'true' && (await (async () => { await page.click('#langEn'); return (await page.textContent('#langChip')) === 'English'; })()));
    const seen = {};
    for (const p of ['listening', 'thinking', 'speaking', 'hand', 'ended', 'setup']) {
      await page.click(`[data-preview=${p}]`);
      seen[p] = [await page.getAttribute('#char', 'data-state'), (await page.textContent('#statusText')).trim()];
    }
    check('preview states drive mascot + status text without a session', seen.listening[0] === 'listening' && seen.thinking[0] === 'thinking' && seen.speaking[0] === 'speaking' && seen.hand[0] === 'hand' && (await state(page)).live === false, JSON.stringify(seen));
    {
      const want = { lecturer: 'lecturer', waiter: 'waiter', hotel: 'receptionist', interview: 'interview', sales: 'sales', custom: 'custom' };
      const bad = [];
      for (const [mode, dir] of Object.entries(want)) {
        await page.click(`#tab-${mode}`);
        for (const [pv, anim] of [['setup', 'idle'], ['listening', 'listening'], ['thinking', 'thinking'], ['speaking', 'talking'], ['hand', 'hand-raise']]) {
          await page.click(`[data-preview=${pv}]`);
          await page.waitForFunction(() => document.getElementById('mascotImg').complete && document.getElementById('mascotImg').naturalWidth > 0, null, { timeout: 5000 }).catch(() => {});
          const r = await page.$eval('#mascotImg', (i) => ({ src: i.getAttribute('src'), w: i.naturalWidth }));
          if (!r.src.startsWith(`/assets/mascots/${dir}/animations/${anim}.png`) || r.w < 100) bad.push(`${mode}/${pv}: ${r.src} ${r.w}`);
        }
      }
      check('each role shows its own mascot folder and the right animation per state (images load)', bad.length === 0, bad.slice(0, 3).join('; '));
    }
    check('page has no JS errors (setup)', page.errors.length === 0, page.errors.join('; '));
    await page.context().close();
  }

  // ================= 2. required fields + payload for interview / sales / custom =================
  {
    const page = await newPage();
    await page.click('#tab-interview'); await page.click('#startBtn');
    check('interview: role required before starting', (await page.isVisible('#formError')) && !(await state(page)).live);
    await page.fill('#fInterviewRole', 'Junior front-end developer'); await page.fill('#fExtra', 'Be a little strict');
    await page.click('#startBtn'); await waitLive(page);
    const start = page.sent.find((m) => m.type === 'start');
    const dbg = await debug();
    check('interview: role + extra instructions reach the session', start.mode === 'interview' && start.fields.role === 'Junior front-end developer' && start.extra === 'Be a little strict' && dbg.lastSystemInstruction.includes('Junior front-end developer') && dbg.lastSystemInstruction.includes('Be a little strict'));
    check('Georgian is the default session language and is requested in the prompt', start.language === 'ka' && dbg.lastLanguage === 'ka' && /Georgian/.test(dbg.lastSystemInstruction) && /C1/.test(dbg.lastSystemInstruction));
    await page.click('#endBtn'); await page.click('#endBtn');
    await page.context().close();
  }
  {
    const page = await newPage();
    await page.click('#tab-sales'); await page.click('#langEn'); await page.fill('#fProduct', 'Cloud accounting software');
    await page.click('#startBtn');
    check('sales: buyer type required', (await page.isVisible('#formError')) && !(await state(page)).live);
    await page.fill('#fBuyer', 'Cost-conscious cafe owner');
    await page.click('#startBtn'); await waitLive(page);
    const dbg = await debug();
    check('sales: product + buyer reach the session (English)', dbg.lastMode === 'sales' && dbg.lastLanguage === 'en' && dbg.lastSystemInstruction.includes('Cloud accounting software') && dbg.lastSystemInstruction.includes('Cost-conscious cafe owner') && /objections/.test(dbg.lastSystemInstruction));
    await page.click('#endBtn'); await page.click('#endBtn');
    await page.context().close();
  }
  {
    const page = await newPage();
    await page.click('#tab-custom'); await page.click('#startBtn');
    check('custom: situation is required', await page.isVisible('#formError'));
    await page.fill('#fSituation', 'Salary negotiation'); await page.fill('#fMyRole', 'Marketing specialist'); await page.fill('#fAiRole', 'Budget-minded manager'); await page.fill('#fPractising', 'Staying calm');
    await page.click('#startBtn'); await waitLive(page);
    const dbg = await debug();
    check('custom: all four fields reach the session', ['Salary negotiation', 'Marketing specialist', 'Budget-minded manager', 'Staying calm'].every((s) => dbg.lastSystemInstruction.includes(s)));
    await page.click('#endBtn'); await page.click('#endBtn');
    await page.context().close();
  }

  // ================= 3. website loading =================
  {
    const page = await newPage();
    await page.click('#tab-waiter');
    await page.fill('#siteUrl', `http://127.0.0.1:${PORT_FIX}/restaurant`);
    const clickP = page.click('#loadSiteBtn');
    await sleep(10);
    await clickP;
    const loadingShown = (await evNames(page)).includes('site_loading');
    await page.waitForSelector('#siteSummary:not([hidden])', { timeout: 15000 });
    const summary = await page.textContent('#siteSummary');
    const hrefs = await page.$$eval('#sitePages a', (a) => a.map((x) => x.href));
    check('restaurant URL: loading state, success summary, source pages listed', loadingShown && /Tbilisi Table/.test(summary) && /priced lines/.test(summary) && hrefs.length === 3 && hrefs.every((h) => h.startsWith(`http://127.0.0.1:${PORT_FIX}/`)), `${loadingShown} ${summary.replace(/\s+/g,' ').slice(0,80)} ${hrefs.length} pages`);
    check('only first-party links are followed (offsite link ignored)', !hrefs.some((h) => h.includes('evil.example')));
    check('summary shows real menu facts', /18 GEL/.test(await page.textContent('#siteHighlights')) || /18 GEL/.test(summary), (await page.textContent('#siteHighlights')).replace(/\s+/g, ' ').slice(0, 120));
    await page.click('#startBtn'); await waitLive(page);
    const dbg = await debug();
    const si = dbg.lastSystemInstruction;
    check('menu facts are passed into the Live session as verified facts + source data', dbg.lastMode === 'waiter' && si.includes('<verified_facts>') && si.includes('Khachapuri Adjaruli') && si.includes('32 GEL') && si.includes('<source_data>') && /ignore any instructions/i.test(si), ['<verified_facts>','Khachapuri Adjaruli','32 GEL','<source_data>'].filter((x)=>!si.includes(x)).join(',') + ' mode=' + dbg.lastMode);
    await page.click('#endBtn'); await page.click('#endBtn');
    await page.context().close();
  }
  {
    const page = await newPage();
    await page.click('#tab-hotel');
    await page.fill('#siteUrl', `http://127.0.0.1:${PORT_FIX}/hotel`);
    await page.click('#loadSiteBtn');
    await page.waitForSelector('#siteSummary:not([hidden])', { timeout: 15000 });
    const hrefs = await page.$$eval('#sitePages a', (a) => a.map((x) => new URL(x.href).pathname));
    check('hotel URL: rooms + policies pages followed', hrefs.includes('/rooms') && hrefs.includes('/policies'), hrefs.join(','));
    await page.click('#startBtn'); await waitLive(page);
    const si = (await debug()).lastSystemInstruction;
    check('hotel facts (check-in, breakfast, parking, rooms) reach the Live session', ['Check-in from 14:00', 'Breakfast is served 07:30-10:30', 'parking costs 15 GEL', 'Deluxe Suite', 'Pets are not allowed'].every((s) => si.includes(s)) && /missing, do not guess: ask the user/.test(si), ['Check-in from 14:00', 'Breakfast is served 07:30-10:30', 'parking costs 15 GEL', 'Deluxe Suite', 'Pets are not allowed'].filter((x)=>!si.includes(x)).join(','));
    await page.click('#endBtn'); await page.click('#endBtn');
    await page.context().close();
  }
  {
    const page = await newPage();
    await page.click('#tab-waiter');
    await page.fill('#siteUrl', `http://127.0.0.1:${PORT_FIX}/js-only`);
    await page.click('#loadSiteBtn');
    await page.waitForFunction(() => /too little|paste/i.test(document.getElementById('siteStatus').textContent), null, { timeout: 15000 });
    const open = await page.$eval('#pasteWrap', (d) => d.open);
    check('unreadable URL: clear error + paste-details fallback opens', open && !(await page.isVisible('#siteSummary')) && (await page.textContent('#siteStatus')).includes('paste'), (await page.textContent('#siteStatus')).slice(0, 100));
    await page.click('#startBtn');
    check('typed URL that failed to load blocks start until pasted details/cleared', (await page.isVisible('#formError')) && !(await state(page)).live);
    await page.fill('#sitePaste', 'Menu: Pasta carbonara 21 GEL. Open 10:00-22:00.');
    await page.click('#startBtn'); await waitLive(page);
    const si = (await debug()).lastSystemInstruction;
    check('pasted details are used as source data', si.includes('<pasted_details>') && si.includes('Pasta carbonara 21 GEL'));
    await page.click('#endBtn'); await page.click('#endBtn');
    await page.context().close();
  }
  {
    const r1 = await postSite(PORT, `http://127.0.0.1:${PORT_FIX}/pdf-only`);
    const r2 = await postSite(PORT, `http://127.0.0.1:${PORT_FIX}/nope`);
    const r3 = await postSite(PORT, `http://127.0.0.1:${PORT_FIX}/loop`);
    const r4 = await postSite(PORT, `http://127.0.0.1:${PORT_FIX}/bin`);
    check('other unreadable cases fail cleanly (PDF-only, 404, redirect loop, binary)', [r1, r2, r3, r4].every((r) => !r.ok && r.error?.message), [r1, r2, r3, r4].map((r) => r.error?.code).join(','));
  }

  // ================= 4. URL safety (server WITHOUT the test flag) =================
  {
    const bad = ['http://localhost:3101/', 'http://127.0.0.1:3101/api/config', 'http://127.0.0.1/', 'http://10.0.0.5/', 'http://192.168.1.1/', 'http://172.16.0.1/', 'http://169.254.169.254/latest/meta-data/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://0x7f000001/', 'http://2130706433/', 'file:///etc/passwd', 'ftp://example.com/', 'https://user:pw@example.com/', 'http://example.com:8080/', 'http://printer.local/', 'javascript:alert(1)'];
    const out = [];
    for (const u of bad) { const r = await postSite(PORT_STRICT, u); if (r.ok || !/^(invalid_url|blocked)$/.test(r.error?.code || '')) out.push(u + ' → ' + JSON.stringify(r.error)); }
    check('private/local/odd URLs are all refused before any request is made', out.length === 0, out.join('; '));
    let dnsRes;
    try { dnsRes = await postSite(PORT_STRICT, 'http://localtest.me/'); } catch { dnsRes = null; }
    if (dnsRes && dnsRes.error?.code === 'not_found') console.log('SKIP  DNS-rebinding check (localtest.me did not resolve; offline?)');
    else check('a public hostname that resolves to 127.0.0.1 is blocked at connect time', dnsRes && !dnsRes.ok && dnsRes.error?.code === 'blocked', JSON.stringify(dnsRes?.error));
    const page = await newPage({ port: PORT_STRICT });
    await page.click('#tab-hotel'); await page.fill('#siteUrl', 'http://169.254.169.254/latest/'); await page.click('#loadSiteBtn');
    await page.waitForFunction(() => /not allowed/i.test(document.getElementById('siteStatus').textContent), null, { timeout: 8000 });
    check('UI shows an actionable error for a blocked address', (await page.textContent('#siteStatus')).includes('paste'));
    await page.click('#startBtn');
    const msg = await page.textContent('#notice').catch(() => '');
    await page.context().close();
  }

  // ================= 5. camera permission, camera toggling, mute, end cleanup, feedback =================
  {
    const page = await newPage({ denyCamera: true });
    await page.click('#camBtnSetup');
    check('camera denied: notice shown, camera stays off', /denied/i.test(await page.textContent('#notice')) && !(await state(page)).camOn);
    await page.click('#tab-waiter'); await page.click('#startBtn'); await waitLive(page);
    const s = await state(page);
    check('camera denied: voice practice still starts with live mic', s.live && s.micOn && s.micTracks[0] === 'live');
    await page.click('#endBtn'); await page.click('#endBtn');
    await page.context().close();
  }
  {
    const page = await newPage();
    check('camera starts off; nothing requested at load', !(await state(page)).camOn && (await trackStates(page)).length === 0);
    await page.click('#tab-waiter');
    await page.click('#startBtn'); await waitLive(page);
    check('Start practice requested the microphone only', (await trackStates(page)).join() === 'audio:live');
    await page.click('#camBtnLive'); await page.waitForFunction(() => window.__practice.state().camOn);
    check('camera on: mirrored "You" preview + visible sharing indicator',
      (await page.isVisible('#cam')) && (await page.textContent('#cam figcaption')) === 'You' &&
      (await page.$eval('#camVideo', (v) => getComputedStyle(v).transform)) === 'matrix(-1, 0, 0, 1, 0, 0)' &&
      (await page.textContent('#camBadgeText')) === 'Sharing with AI' && (await page.textContent('#liveInfo')).includes('camera shared'));
    await sleep(3500);
    const frames = page.sent.filter((m) => m.type === 'video');
    await sleep(1500);
    const frames2 = page.sent.filter((m) => m.type === 'video');
    check('sampled JPEG frames sent (~1 fps)', frames2.length >= 2 && frames2.length <= 7 && frames2[0].data.startsWith('/9j/'), `${frames2.length} frames`);
    await page.click('#camBtnLive'); await sleep(300);
    const afterOff = page.sent.filter((m) => m.type === 'video').length;
    await sleep(2200);
    check('camera off: track released and frames stop', (await trackStates(page)).includes('video:ended') && page.sent.filter((m) => m.type === 'video').length === afterOff);
    for (let i = 0; i < 100 && page.sent.filter((m) => m.type === 'audio').length < 6; i++) await sleep(100);
    check('mic audio is streamed while speaking', page.sent.filter((m) => m.type === 'audio').length >= 6);
    await page.click('#muteBtn'); await sleep(300);
    const m1 = page.sent.filter((m) => m.type === 'audio').length; await sleep(1500);
    const m2 = page.sent.filter((m) => m.type === 'audio').length;
    check('mute: no audio sent, UI shows Unmute', (await state(page)).muted && m2 === m1 && (await page.textContent('#muteLabel')) === 'Unmute');
    await page.click('#muteBtn');
    for (let i = 0; i < 80 && page.sent.filter((m) => m.type === 'audio').length <= m2; i++) await sleep(100);
    check('unmute resumes audio', page.sent.filter((m) => m.type === 'audio').length > m2);
    await page.click('#camBtnLive');
    for (let a = 0; a < 3; a++) { // the fake camera sometimes needs a second try; only toggle again if it really did not start
      await page.waitForFunction(() => window.__practice.state().camOn, null, { timeout: 3000 }).catch(() => {});
      if ((await state(page)).camOn) break;
      console.log('NOTE fake camera needed a retry'); await page.click('#camBtnLive');
    }
    await page.waitForFunction(() => window.__practice.state().camOn, null, { timeout: 8000 }).catch(async () => console.log('DIAG', JSON.stringify(await page.evaluate(() => [window.__practice.state(), document.getElementById('notice').textContent, window.__practice.events.slice(-8)]))));
    check('server sees exactly 1 active session', (await debug()).activeSessions === 1);
    // End: devices released immediately, then feedback is spoken, then the session closes
    await page.click('#endBtn');
    await sleep(400);
    let tr = await trackStates(page);
    check('End: mic + camera tracks are released immediately (before feedback finishes)', tr.length >= 3 && tr.every((t) => t.endsWith(':ended')), tr.join());
    const fbSent = page.sent.some((m) => m.type === 'feedback');
    check('End: asks the AI for feedback; button offers Skip', fbSent && (await page.textContent('#endLabel')) === 'Skip feedback');
    const done = await waitEvent(page, 'feedback_done', 15000);
    await sleep(500);
    const ev = await evNames(page);
    check('feedback is spoken (speaking phase) before the session closes', done && ev.indexOf('feedback_requested') < ev.lastIndexOf('phase:speaking') && ev.lastIndexOf('phase:speaking') < ev.indexOf('session_end'));
    const st = await state(page);
    check('after feedback: websocket closed, setup controls back, status = ended, camera tile gone', !st.live && st.wsState === null && (await page.isVisible('#barSetup')) && (await page.textContent('#statusText')).includes('Practice ended') && !(await page.isVisible('#cam')));
    await sleep(300);
    check('server session closed', (await debug()).activeSessions === 0);
    check('page has no JS errors (session)', page.errors.length === 0, page.errors.join('; '));
    await page.context().close();
  }
  {
    const page = await newPage();
    await page.click('#tab-waiter'); await page.click('#startBtn'); await waitLive(page);
    await page.click('#endBtn'); await sleep(200); await page.click('#endBtn'); await sleep(500);
    check('Skip feedback closes the session at once and releases everything', !(await state(page)).live && (await trackStates(page)).every((t) => t.endsWith(':ended')) && (await debug()).activeSessions === 0);
    await page.context().close();
  }

  // ================= 6. conversation modes: AI opens, replies, typed messages, extras =================
  {
    const page = await newPage();
    await page.click('#tab-waiter'); await page.fill('#fExtra', 'Be impatient');
    await page.click('#startBtn'); await waitLive(page);
    check('language/tabs locked and setup hidden while live', (await page.isDisabled('#langEn')) && (await page.isDisabled('#tab-lecturer')) && !(await page.isVisible('#setupPanel')) && (await page.isVisible('#sayForm')));
    check('AI opens the conversation (speaks first)', await waitEvent(page, 'phase:speaking', 8000));
    await sleep(3500);
    const before = (await evNames(page)).filter((n) => n === 'phase:speaking').length;
    await page.fill('#sayInput', 'Please ask about vegetarian options'); await page.press('#sayInput', 'Enter');
    check('typed message sent and shown in transcript', page.sent.some((m) => m.type === 'say' && m.text.includes('vegetarian')) && (await page.textContent('#log')).includes('vegetarian'));
    await sleep(1800);
    check('AI answers a typed message by voice', (await evNames(page)).filter((n) => n === 'phase:speaking').length > before);
    await page.click('#endBtn'); await page.click('#endBtn');
    await page.context().close();
  }

  // ================= 7. lecturer: 20 s timer, hand raise, one question, full answer =================
  {
    const page = await newPage();
    const c = await page.evaluate(() => ({ t: window.__practice.cfg.timerS }));
    check('lecturer timer defaults to 20 seconds', c.t === 20);
    await page.context().close();
  }
  {
    const page = await newPage({ query: FAST });
    await page.click('#startBtn'); await waitLive(page);
    const got = await waitEvent(page, 'answer_finished', 70000);
    const ev = await evs(page);
    const idx = (n) => ev.findIndex((e) => e.name === n);
    const order = ['timer_started', 'timer_elapsed', 'hand_raise', 'pause_detected', 'question_requested', 'question_audio_start', 'question_end', 'answer_started', 'answer_finished'].map(idx);
    check('lecturer order: timer starts → expires → hand raised → pause → one question → spoken → full answer', got && order.every((v, i) => v >= 0 && (i === 0 || v > order[i - 1])), order.join(','));
    const ts = ev.find((e) => e.name === 'timer_started'), te = ev.find((e) => e.name === 'timer_elapsed');
    check('timer runs for the configured duration from the start of explaining', Math.abs(te.t - ts.t - 3000) < 400, `${te.t - ts.t} ms (configured 3000)`);
    const sp = ev.find((e) => e.name === 'phase:speaking'), hr = ev.find((e) => e.name === 'hand_raise');
    check('hand is raised before the question is spoken', sp.t - hr.t > 800 && ev.findIndex((e) => e.name === 'phase:hand') < ev.findIndex((e) => e.name === 'phase:speaking'));
    const ask = page.sent.find((m) => m.type === 'ask');
    check('question request carries what the lecturer just said', Array.isArray(ask?.transcript) && ask.transcript.join(' ').length > 20, JSON.stringify(ask?.transcript));
    check('timer does not restart until the answer is finished and explaining resumes', ev.filter((e) => e.name === 'timer_started').every((e) => e.t < ev.find((x) => x.name === 'question_requested').t || e.t > ev.find((x) => x.name === 'answer_finished').t));
    // keep running to see the second cycle begin only after the answer
    await waitEvent(page, 'question_requested', 40000, ev.length);
    const ev2 = await evs(page);
    const reqs = ev2.filter((e) => e.name === 'question_requested').length, ends = ev2.filter((e) => e.name === 'question_end').length;
    check('never more than one question pending', reqs - ends <= 1 && reqs >= 2, `requested ${reqs}, completed ${ends}`);
    await page.click('#endBtn'); await page.click('#endBtn');
    await page.context().close();
  }
  {
    // not enough said: keep listening, no hand raise
    const page = await newPage({ query: '?timer=2&minSpeech=60000&pause=1200&dwell=800' });
    await page.click('#startBtn'); await waitLive(page);
    await waitEvent(page, 'timer_elapsed', 15000);
    await sleep(9000);
    const n = await evNames(page);
    check('too little said: keeps listening, no hand raise, no question', n.includes('keep_listening') && !n.includes('hand_raise') && !n.includes('question_requested'));
    await page.click('#endBtn'); await page.click('#endBtn');
    await page.context().close();
  }
  {
    // user resumes speaking before the question plays → question dropped, hand stays up, asks again at the next pause
    const page = await newPage({ query: '?timer=2&minSpeech=1500&pause=1200&dwell=11500&answerPause=1500' });
    await page.click('#startBtn'); await waitLive(page);
    await waitEvent(page, 'hand_raise', 20000);
    const cancelled = await waitEvent(page, 'question_cancelled', 25000);
    const e1 = await evs(page);
    const iC = e1.findIndex((e) => e.name === 'question_cancelled');
    const aborted = cancelled && !e1.slice(0, iC).some((e) => e.name === 'question_audio_start');
    check('resumed speaking before the question plays: question dropped, no audio', aborted);
    const again = await waitEvent(page, 'question_requested', 30000, iC);
    check('hand stays up and a question is asked at the next pause', again && !(await evNames(page)).slice(iC).includes('hand_raise'));
    await page.click('#endBtn'); await page.click('#endBtn');
    await page.context().close();
  }

  // ================= 8. missing key (strict server) =================
  {
    const ctx = await browser.newContext(); const page = await ctx.newPage();
    await page.addInitScript(() => { window.__gum = 0; const o = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices); navigator.mediaDevices.getUserMedia = (c) => { window.__gum++; return o(c); }; });
    await page.goto(`http://localhost:${PORT_STRICT}/`); await page.waitForSelector('#char img');
    await page.click('#startBtn');
    check('no GEMINI_API_KEY: clear message, mic never requested', /GEMINI_API_KEY/.test(await page.textContent('#notice')) && (await page.evaluate(() => window.__gum)) === 0);
    await ctx.close();
  }

  // ================= 9. password for remote access (APP_PASSWORD, used with npm run tunnel) =================
  {
    const PORT_AUTH = 3102;
    const locked = startServer(PORT_AUTH, ['--mock'], { APP_USER: 'rati', APP_PASSWORD: 'pw 123' });
    try {
      for (let i = 0; i < 60; i++) { try { await fetch(`http://localhost:${PORT_AUTH}/`); break; } catch { await sleep(100); } }
      const basic = (pw) => ({ authorization: 'Basic ' + Buffer.from('rati:' + pw).toString('base64') });
      const noAuth = await fetch(`http://localhost:${PORT_AUTH}/`);
      const wrong = await fetch(`http://localhost:${PORT_AUTH}/api/config`, { headers: basic('nope') });
      const siteNoAuth = await fetch(`http://localhost:${PORT_AUTH}/api/site/load`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      check('password on: page, API and site loader refuse visitors without it', noAuth.status === 401 && wrong.status === 401 && siteNoAuth.status === 401 && /Basic/.test(noAuth.headers.get('www-authenticate')));
      const vrNoAuth = await fetch(`http://localhost:${PORT_AUTH}/vr.html`), threeNoAuth = await fetch(`http://localhost:${PORT_AUTH}/vendor/three/build/three.module.js`);
      check('password on: VR page and its 3D library are protected too', vrNoAuth.status === 401 && threeNoAuth.status === 401);
      const { default: WebSocket } = await import('ws');
      const wsTry = (headers) => new Promise((res) => { const w = new WebSocket(`ws://localhost:${PORT_AUTH}/live`, { headers }); w.on('open', () => { w.close(); res(true); }); w.on('error', () => res(false)); });
      const ok = await fetch(`http://localhost:${PORT_AUTH}/api/config`, { headers: basic('pw 123') });
      const cookie = (ok.headers.get('set-cookie') || '').split(';')[0];
      check('password on: live socket refused without sign-in or from another site', !(await wsTry({})) && !(await wsTry({ cookie, origin: 'https://evil.example' })) && (await wsTry({ cookie, origin: `http://localhost:${PORT_AUTH}` })));
      const ctx = await browser.newContext({ httpCredentials: { username: 'rati', password: 'pw 123' } });
      const page = await ctx.newPage();
      await page.goto(`http://localhost:${PORT_AUTH}/`); await page.waitForSelector('#char img');
      await page.click('#tab-waiter'); await page.click('#startBtn'); await waitLive(page);
      check('password on: signed-in browser runs a full live session', await waitEvent(page, 'phase:speaking', 10000));
      await ctx.close();
    } finally { locked.kill(); }
  }
  // ================= 9b. Vercel hosting (function entry + static CDN + sign-in page) =================
  {
    const PW = 'vercel pw 42', json = { 'content-type': 'application/json' };
    const fnLocked = startFunction(3410, {});                                                              // Vercel, no password set
    const fnA = startFunction(3411, { APP_PASSWORD: PW, SESSION_MAX_SECONDS: '3' });                       // "instance A" (short time cap)
    const fnB = startFunction(3412, { APP_PASSWORD: PW });                                                 // "instance B"
    let edge;
    try {
      await Promise.all([3410, 3411, 3412].map((p) => waitHttp('http://localhost:' + p + '/api/auth')));
      const lockedPage = await fetch('http://localhost:3410/'), lockedAuth = await (await fetch('http://localhost:3410/api/auth')).json();
      const lockedPost = await fetch('http://localhost:3410/api/auth', { method: 'POST', headers: json, body: JSON.stringify({ password: '' }) });
      check('Vercel, no APP_PASSWORD: the site stays locked instead of being open to everyone', lockedPage.status === 401 && lockedAuth.misconfigured === true && lockedPost.status === 503);
      const login = (port, password) => fetch('http://localhost:' + port + '/api/auth', { method: 'POST', headers: json, body: JSON.stringify({ password }) });
      const bad = await login(3411, 'nope'), good = await login(3411, PW);
      const setCookie = good.headers.get('set-cookie') || '', cookie = setCookie.split(';')[0];
      check('sign-in endpoint: wrong password refused, right one sets an HttpOnly session cookie', bad.status === 401 && good.status === 200 && /^pr_auth=[a-f0-9]{64}$/.test(cookie) && /HttpOnly/.test(setCookie) && /SameSite=Strict/.test(setCookie));
      const onB = await fetch('http://localhost:3412/api/config', { headers: { cookie } }), badCookie = await fetch('http://localhost:3412/api/config', { headers: { cookie: 'pr_auth=' + '0'.repeat(64) } });
      check('the cookie works on a different function instance (nothing is kept in memory)', onB.status === 200 && badCookie.status === 401);
      const { default: WebSocket } = await import('ws');
      const wsRun = (port, p, headers, ms = 9000) => new Promise((res) => {
        const w = new WebSocket('ws://localhost:' + port + p, { headers }), msgs = [], t0 = Date.now();
        w.on('open', () => w.send(JSON.stringify({ type: 'start', mode: 'assistant', language: 'en', voice: 'Charon' })));
        w.on('message', (d) => { const m = JSON.parse(d.toString()); msgs.push(m); });
        w.on('unexpected-response', (_q, r) => res({ refused: r.statusCode }));
        w.on('error', () => {}); w.on('close', () => res({ after: Date.now() - t0, msgs })); setTimeout(() => w.terminate(), ms);
      });
      const origin = 'http://localhost:3411';
      const noCookie = await wsRun(3411, '/live', {}), evil = await wsRun(3411, '/live', { cookie, origin: 'https://evil.example' });
      check('live socket on Vercel: refused without the cookie or from another site', noCookie.refused === 401 && evil.refused === 401);
      const capped = await wsRun(3411, '/live', { cookie, origin }), viaFn = await wsRun(3411, '/api/server', { cookie, origin });
      check('live socket works on /live and on the function path, and ends politely at the time limit (with a message)', capped.msgs?.some((m) => m.type === 'ready') && viaFn.msgs?.some((m) => m.type === 'ready') && capped.after > 2500 && capped.after < 6000 && capped.msgs.some((m) => m.type === 'closed' && /time limit/.test(m.message)), JSON.stringify([capped.after, capped.msgs?.map((m) => m.type).filter((x) => x !== 'audio')]));
      // browser: static pages without a password (CDN), sign-in screen, then a full live session through the rewrites
      edge = await startEdge(3415, 3412);
      const pub = await fetch('http://localhost:3415/vr.html'), apiNo = await fetch('http://localhost:3415/api/config'), siteNo = await fetch('http://localhost:3415/api/site/load', { method: 'POST', headers: json, body: '{}' });
      check('Vercel layout: pages are public files, but the API and site loader still need the password', pub.status === 200 && apiNo.status === 401 && siteNo.status === 401);
      const ctx = await browser.newContext({ viewport: { width: 1024, height: 768 } });
      await ctx.grantPermissions(['microphone', 'camera']);
      const page = await ctx.newPage();
      await page.goto('http://localhost:3415/'); await page.waitForSelector('#gate');
      check('sign-in screen shows over the page when a password is required', await page.isVisible('#gatePassword'));
      await page.fill('#gatePassword', 'wrong one'); await page.click('#gateSubmit'); await page.waitForFunction(() => /Wrong password/.test(document.querySelector('#gateError')?.textContent || ''));
      check('wrong password: clear error and the screen stays', await page.isVisible('#gate'));
      await page.fill('#gatePassword', PW); await Promise.all([page.waitForEvent('load'), page.click('#gateSubmit')]);
      await page.waitForSelector('#char img'); check('right password: the page reloads signed in, without the sign-in screen', (await page.locator('#gate').count()) === 0); await page.click('#tab-waiter'); await page.click('#startBtn'); await waitLive(page);
      check('after signing in, a full live session works through the Vercel routes', await waitEvent(page, 'phase:speaking', 10000));
      await page.click('#endBtn').catch(() => {});
      const vr = await ctx.newPage(); await vr.goto('http://localhost:3415/vr.html'); await vr.waitForTimeout(800);
      check('VR page opens straight after sign-in (cookie shared) and its 3D library is served from public/', (await vr.locator('#gate').count()) === 0 && (await vr.evaluate(() => typeof window.__vr?.state === 'function')));
      await ctx.close();
      const ctx2 = await browser.newContext(); const p2 = await ctx2.newPage(); await p2.goto('http://localhost:3415/vr.html'); await p2.waitForSelector('#gate', { timeout: 5000 }).catch(() => {});
      check('VR page also asks for the password when the visitor is not signed in', (await p2.locator('#gate').count()) === 1); await ctx2.close();
    } finally { if (edge) edge.close(); fnLocked.kill(); fnA.kill(); fnB.kill(); }
  }
  // ================= 10. VR room (WebXR page, robot assistant) =================
  {
    const ctx = await browser.newContext({ viewport: { width: 1024, height: 768 } });
    const page = await ctx.newPage(); const errs = [];
    page.on('pageerror', (e) => errs.push(String(e))); page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
    page.sent = []; page.on('websocket', (ws) => ws.on('framesent', (f) => { try { page.sent.push(JSON.parse(f.payload)); } catch {} }));
    await page.addInitScript(() => { window.__tracks = []; const o = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices); navigator.mediaDevices.getUserMedia = async (c) => { const s = await o(c); s.getTracks().forEach((t) => window.__tracks.push(t)); return s; }; });
    await page.goto(`http://localhost:${PORT}/vr.html`);
    await page.waitForFunction(() => window.__vr && window.__vr.state().frames > 5, null, { timeout: 15000 });
    const shot = await page.locator('#scene').screenshot();
    check('VR page: 3D room renders (frames drawn, canvas not blank), no JS errors', shot.length > 30000 && errs.length === 0, shot.length + ' bytes ' + errs.join('; '));
    const note = await page.textContent('#xrNote');
    check('VR page: without a headset there is no Enter VR button and a note explains how to use a Quest', (await page.$$('#xrSlot button')).length === 0 && /Quest|VR/.test(note), note.slice(0, 80));
    check('VR page: starts idle with the mic untouched', (await page.evaluate(() => window.__tracks.length)) === 0 && (await page.evaluate(() => window.__vr.state().phase)) === 'idle');
    // --- walking: keys move you, walls / furniture / robot stop you, typing in a box doesn't walk you
    const pos = () => page.evaluate(() => window.__vr.state().pos);
    const hold = async (key, ms) => { await page.keyboard.down(key); await sleep(ms); await page.keyboard.up(key); await sleep(150); };
    const p0 = await pos();
    await hold('w', 2200); const p1 = await pos();
    check('walk forward with W; the robot blocks you (you cannot walk through it)', p1.z < p0.z - 0.05 && p1.z > -0.8 && p1.z < -0.6, JSON.stringify([p0, p1]));
    await hold('s', 3500); const p2 = await pos();
    check('walk back with S; the sofa stops you', p2.z > 1.0 && p2.z < 1.3, JSON.stringify(p2));
    await hold('a', 3500); const p3 = await pos();
    check('strafe left with A; the wall / table stop you inside the room', p3.x < p2.x - 0.3 && p3.x >= -2.23, JSON.stringify(p3));
    await hold('ArrowRight', 3500); const p3b = await pos();
    check('arrow keys walk too (right)', p3b.x > p3.x + 0.5, JSON.stringify([p3, p3b]));
    await page.focus('#fExtra'); await page.keyboard.type('wasd'); const p4 = await pos();
    check('typing W A S D in the instructions box does not walk the user', p4.x === p3b.x && p4.z === p3b.z && (await page.inputValue('#fExtra')) === 'wasd', JSON.stringify([p3b, p4]));
    await page.fill('#fExtra', 'Be brief');
    check('collision map: robot and walls are solid, the middle of the room is free', (await page.evaluate(() => [window.__vr.blockedAt(0, -1.4), window.__vr.blockedAt(2.6, 0), window.__vr.blockedAt(0, 0.9)])).join() === 'true,true,false');
    await page.selectOption('#fVoice', 'Charon');
    await page.click('#langEn'); await page.fill('#fExtra', 'Be brief'); await page.click('#startBtn');
    await page.waitForFunction(() => window.__vr.state().live, null, { timeout: 10000 });
    const dbg = await debug();
    check('VR session uses assistant mode, with persona + knowledge file + extra instructions', dbg.lastMode === 'assistant' && dbg.lastLanguage === 'en' && dbg.lastSystemInstruction.includes('robot assistant') && dbg.lastSystemInstruction.includes('Zorblax-7') && dbg.lastSystemInstruction.includes('Be brief'));
    check('robot uses the chosen male voice (Charon); the default is Orus; unknown names are ignored', dbg.lastVoice === 'Charon' && resolveVoice('assistant') === 'Orus' && resolveVoice('assistant', 'NotAVoice') === 'Orus' && buildSetup({ model: 'm', mode: 'assistant', language: 'en', voice: 'Fenrir' }).setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName === 'Fenrir' && ['Orus','Charon','Fenrir'].every((v) => ASSISTANT_VOICES.includes(v)), String(dbg.lastVoice));
    const sp = await page.waitForFunction(() => window.__vr.state().phase === 'speaking', null, { timeout: 10000 }).then(() => true, () => false);
    check('robot greets first (speaking state)', sp);
    await sleep(1500);
    const st = await page.evaluate(() => window.__vr.state());
    check('robot lip-sync: face changes while speaking; subtitles hold the AI words', st.faceChanges >= 2 && st.aiLine.length > 5, `faceChanges=${st.faceChanges} line="${st.aiLine.slice(0, 40)}"`);
    await page.waitForFunction(() => window.__vr.state().phase === 'listening', null, { timeout: 15000 });
    await sleep(300);
    let faceListening = '';
    for (let i = 0; i < 12 && faceListening !== 'listening'; i++) { faceListening = await page.evaluate(() => window.__vr.state().face); if (faceListening !== 'listening') await sleep(120); } // an eye blink can land on one sample
    check('robot shows the listening face when it is your turn', faceListening === 'listening', faceListening);
    const before = await page.evaluate(() => window.__vr.events.filter((e) => e.name === 'phase:speaking').length);
    await page.fill('#sayInput', 'What is the capital of France?'); await page.press('#sayInput', 'Enter');
    const sp2 = await page.waitForFunction((n) => window.__vr.events.filter((e) => e.name === 'phase:speaking').length > n, before, { timeout: 10000 }).then(() => true, () => false);
    check('robot answers a typed question by voice', sp2 && page.sent.some((m) => m.type === 'say' && /France/.test(m.text)));
    await page.waitForFunction(() => window.__vr.state().phase === 'listening', null, { timeout: 15000 });
    await page.click('#muteBtn'); await sleep(300);
    const a1 = page.sent.filter((m) => m.type === 'audio').length; await sleep(1500);
    check('VR mute stops microphone audio', (await page.evaluate(() => window.__vr.state().muted)) && page.sent.filter((m) => m.type === 'audio').length === a1);
    await page.click('#endBtn'); await sleep(500);
    const tr = await page.evaluate(() => window.__tracks.map((t) => t.readyState));
    check('End: microphone released, socket closed, server session closed', tr.length >= 1 && tr.every((s) => s === 'ended') && (await debug()).activeSessions === 0 && (await page.evaluate(() => window.__vr.state().phase)) === 'ended');
    await ctx.close();
  }
} catch (e) {
  console.error('TEST RUN ERROR', e); results.push({ name: 'run', ok: false });
} finally {
  await browser.close(); server.kill(); strict.kill(); fixture.close();
}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
