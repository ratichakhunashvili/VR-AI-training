import 'dotenv/config';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import { attachGeminiSession, ASSISTANT_VOICES } from './gemini.js';
import { attachMockSession, mockDebug } from './mock.js';
import { loadWebsite, SiteError } from './site.js';
import { MODES, cleanFields, cleanSite, loadAssistantFiles } from './prompts.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const MODEL = (process.env.GEMINI_MODEL || 'gemini-3.8-live').trim();
const API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const MOCK = process.argv.includes('--mock') || process.env.MOCK_GEMINI === '1';

// Optional password, for when the app is reachable from outside this PC (ngrok or another tunnel, a headset).
// Set APP_PASSWORD in .env to turn it on; the username is APP_USER (default "practice").
const APP_USER = (process.env.APP_USER || 'practice').trim();
const APP_PASSWORD = (process.env.APP_PASSWORD || '').trim();
const AUTH_TOKEN = APP_PASSWORD ? crypto.randomBytes(32).toString('hex') : ''; // per-run cookie value; restart = sign in again
const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
function authorized(req) {
  if (!APP_PASSWORD) return true;
  const cookie = /(?:^|;\s*)pr_auth=([a-f0-9]+)/.exec(req.headers.cookie || '')?.[1];
  if (cookie && same(cookie, AUTH_TOKEN)) return true;
  const m = /^Basic\s+(.+)$/i.exec(req.headers.authorization || '');
  if (!m) return false;
  const [user, ...rest] = Buffer.from(m[1], 'base64').toString('utf8').split(':');
  return same(user, APP_USER) && same(rest.join(':'), APP_PASSWORD);
}

const app = express();
app.set('trust proxy', 'loopback'); // a local tunnel forwards the visitor's address in X-Forwarded-For (used by the rate limit)
app.use((req, res, next) => {
  if (authorized(req)) {
    if (APP_PASSWORD && !(req.headers.cookie || '').includes('pr_auth=' + AUTH_TOKEN)) {
      res.setHeader('Set-Cookie', `pr_auth=${AUTH_TOKEN}; Path=/; HttpOnly; SameSite=Strict${req.secure ? '; Secure' : ''}`);
    }
    return next();
  }
  res.setHeader('WWW-Authenticate', 'Basic realm="Practice Room", charset="UTF-8"');
  res.status(401).send('Password required.');
});
app.use(express.json({ limit: '20kb' }));
app.use('/vendor/three', express.static(path.join(__dirname, '..', 'node_modules', 'three'), { maxAge: '1d' }));
app.use(express.static(path.join(__dirname, '..', 'public'), { setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') }));

let active = 0;
app.get('/api/config', (_req, res) => res.json({ model: MODEL, hasKey: Boolean(API_KEY), mock: MOCK, assistantVoices: ASSISTANT_VOICES }));
app.get('/api/debug', (_req, res) => res.json({ activeSessions: active, mock: MOCK, ...(MOCK ? mockDebug : {}) }));

// ---- website loader (simple per-client rate limit) ----
const hits = new Map();
function limited(ip) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < 60000);
  arr.push(now); hits.set(ip, arr);
  return arr.length > (Number(process.env.PRACTICE_ROOM_RATE_LIMIT) || 12);
}
app.post('/api/site/load', async (req, res) => {
  if (limited(req.ip)) return res.status(429).json({ ok: false, error: { code: 'rate_limited', message: 'Too many requests. Wait a minute and try again.' } });
  try {
    const result = await loadWebsite(req.body?.url, req.body?.kind);
    res.json({ ok: true, ...result });
  } catch (e) {
    const known = e instanceof SiteError;
    if (!known) console.error('site load failed:', e);
    res.status(known ? 422 : 500).json({ ok: false, error: { code: known ? e.code : 'failed', message: known ? e.message : 'Could not load that website. You can paste the details instead.' } });
  }
});

const server = http.createServer(app);
const wss = new WebSocketServer({
  server, path: '/live', maxPayload: 4 * 1024 * 1024,
  verifyClient: ({ req, origin }) => {
    if (!authorized(req)) return false;
    // when exposed, only accept the live connection from this app's own page
    if (APP_PASSWORD && origin) { try { return new URL(origin).host === req.headers.host; } catch { return false; } }
    return true;
  },
});

wss.on('connection', (ws) => {
  let session = null;
  const send = (obj) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj)); };

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw.toString()); } catch { return; }
    if (m.type === 'start' && !session) {
      const start = {
        mode: MODES.includes(m.mode) ? m.mode : 'lecturer',
        language: m.language === 'en' ? 'en' : 'ka',
        fields: cleanFields(m.fields),
        extra: String(m.extra || '').slice(0, 800),
        site: cleanSite(m.site),
        voice: ASSISTANT_VOICES.includes(m.voice) ? m.voice : undefined,
      };
      if (MOCK) session = attachMockSession({ start, send, log: (s) => console.log('[mock]', s) });
      else if (!API_KEY) { send({ type: 'error', message: 'GEMINI_API_KEY is not set on the server. Add it to .env and restart.' }); return; }
      else session = attachGeminiSession({ start, model: MODEL, apiKey: API_KEY, send });
      active++;
      return;
    }
    if (m.type === 'end') { ws.close(); return; }
    session?.handle(m);
  });
  ws.on('close', () => { if (session) { session.close(); session = null; active--; } });
});

server.listen(PORT, () => {
  console.log(`Practice Room running at http://localhost:${PORT}`);
  { const a = loadAssistantFiles(); console.log(`VR assistant: persona loaded, ${a.docs.length} knowledge file(s), ${a.chars} chars`); }
  console.log(`Model: ${MODEL} | API key: ${API_KEY ? 'set' : 'MISSING'}${MOCK ? ' | MOCK mode (simulated Gemini)' : ''} | password: ${APP_PASSWORD ? 'on (user "' + APP_USER + '")' : 'off'}`);
});
