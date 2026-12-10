import 'dotenv/config';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import { attachGeminiSession } from './gemini.js';
import { attachMockSession, mockDebug } from './mock.js';
import { loadWebsite, SiteError } from './site.js';
import { MODES, cleanFields, cleanSite } from './prompts.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const MODEL = (process.env.GEMINI_MODEL || 'gemini-3.8-live').trim();
const API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const MOCK = process.argv.includes('--mock') || process.env.MOCK_GEMINI === '1';

const app = express();
app.use(express.json({ limit: '20kb' }));
app.use(express.static(path.join(__dirname, '..', 'public'), { setHeaders: (res) => res.setHeader('Cache-Control', 'no-cache') }));

let active = 0;
app.get('/api/config', (_req, res) => res.json({ model: MODEL, hasKey: Boolean(API_KEY), mock: MOCK }));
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
const wss = new WebSocketServer({ server, path: '/live', maxPayload: 4 * 1024 * 1024 });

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
  console.log(`Model: ${MODEL} | API key: ${API_KEY ? 'set' : 'MISSING'}${MOCK ? ' | MOCK mode (simulated Gemini)' : ''}`);
});
