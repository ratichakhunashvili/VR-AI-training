// npm run tunnel — start Practice Room and an ngrok HTTPS tunnel to it, for opening the app on a VR headset.
// Requires: ngrok installed and signed in (ngrok config add-authtoken ...), and APP_PASSWORD set in .env.
import 'dotenv/config';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT) || 3000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (msg) => { console.error('\n' + msg + '\n'); process.exit(1); };

if (!(process.env.APP_PASSWORD || '').trim()) {
  fail('APP_PASSWORD is empty in .env.\nThe tunnel makes the app reachable from the internet, and every session uses your Gemini key.\nAdd a password to .env first, for example:\n  APP_PASSWORD=pick-something-long');
}
if (spawnSync('ngrok', ['version'], { shell: process.platform === 'win32' }).status !== 0) {
  fail('ngrok was not found. Install it (winget install ngrok.ngrok), sign in once with\n  ngrok config add-authtoken YOUR_TOKEN\nthen run npm run tunnel again.');
}
try {
  const r = await fetch('http://127.0.0.1:4040/api/tunnels', { signal: AbortSignal.timeout(1500) });
  if (r.ok) fail('Another ngrok is already running (only one tunnel is allowed on the free plan).\nClose that window (Ctrl+C) and run npm run tunnel again.');
} catch { /* nothing running: good */ }

const children = [];
const stopAll = () => { for (const c of children) { try { c.kill(); } catch {} } };
process.on('SIGINT', () => { stopAll(); process.exit(0); });
process.on('exit', stopAll);

const app = spawn(process.execPath, [path.join(root, 'server', 'index.js')], { stdio: 'inherit', env: process.env });
children.push(app);
app.on('exit', (code) => { console.error(`Practice Room stopped (${code}).`); stopAll(); process.exit(code || 0); });

for (let i = 0; i < 50; i++) { // wait for the app
  try { const r = await fetch(`http://localhost:${PORT}/api/config`); if (r.status === 200 || r.status === 401) break; } catch {}
  await sleep(200);
}

const ngrok = spawn('ngrok', ['http', String(PORT), '--log', 'stdout', '--log-format', 'logfmt', '--log-level', 'warn'], { stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' });
children.push(ngrok);
let ngrokOut = '';
ngrok.stdout.on('data', (d) => (ngrokOut += d));
ngrok.stderr.on('data', (d) => (ngrokOut += d));
ngrok.on('exit', (code) => { console.error(`\nngrok stopped (${code}).\n${ngrokOut.trim().slice(-600)}`); stopAll(); process.exit(1); });

let url = '';
for (let i = 0; i < 60 && !url; i++) {
  await sleep(250);
  try { url = (await (await fetch('http://127.0.0.1:4040/api/tunnels')).json()).tunnels.find((t) => t.public_url.startsWith('https://'))?.public_url || ''; } catch {}
}
if (!url) fail('ngrok did not report a tunnel address.\n' + ngrokOut.trim().slice(-600));

console.log(`
  Open this on the headset:   ${url}
  Sign in as "${(process.env.APP_USER || 'practice').trim()}" with your APP_PASSWORD.
  (ngrok's free plan first shows a warning page: press "Visit Site".)

  Press Ctrl+C here to stop the app and the tunnel.
`);
