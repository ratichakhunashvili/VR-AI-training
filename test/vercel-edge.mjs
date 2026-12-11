// Test helper: imitates how Vercel serves this project, so the real browser flow can be checked without a deployment.
//   - files in public/ are served directly with NO password (Vercel's CDN does not run our code)
//   - the paths in vercel.json "rewrites" (/live, /api/...) go to the function (api/server.js), including WebSocket upgrades
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.json': 'application/json', '.svg': 'image/svg+xml', '.txt': 'text/plain' };

export function startFunction(port, env = {}) {
  const p = spawn(process.execPath, ['--input-type=module', '-e', `import s from './api/server.js'; s.listen(${port});`], {
    cwd: root, env: { ...process.env, VERCEL: '1', MOCK_GEMINI: '1', GEMINI_API_KEY: '', ...env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  p.logs = ''; p.stdout.on('data', (d) => (p.logs += d)); p.stderr.on('data', (d) => (p.logs += d));
  return p;
}

export function rewriteTargets() {
  const cfg = JSON.parse(fs.readFileSync(path.join(root, 'vercel.json'), 'utf8'));
  const res = (cfg.rewrites || []).map((r) => ({ re: new RegExp('^' + r.source.replace(/:path\*/g, '.*') + '(\\?.*)?$'), to: r.destination }));
  return (url) => res.find((r) => r.re.test(url))?.to;
}

export function startEdge(port, fnPort) {
  const route = rewriteTargets();
  const server = http.createServer((req, res) => {
    if (route(req.url)) {
      const up = http.request({ host: '127.0.0.1', port: fnPort, path: req.url, method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
      up.on('error', () => { res.statusCode = 502; res.end('bad gateway'); });
      return req.pipe(up);
    }
    let rel = decodeURIComponent(req.url.split('?')[0]); if (rel.endsWith('/')) rel += 'index.html';
    const file = path.join(root, 'public', rel);
    if (!file.startsWith(path.join(root, 'public')) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.statusCode = 404; return res.end('not found'); }
    res.setHeader('content-type', TYPES[path.extname(file)] || 'application/octet-stream'); fs.createReadStream(file).pipe(res);
  });
  server.on('upgrade', (req, socket, head) => {
    if (!route(req.url)) return socket.destroy();
    const up = net.connect(fnPort, '127.0.0.1', () => {
      up.write(`${req.method} ${req.url} HTTP/1.1\r\n` + Object.entries(req.headers).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\n');
      if (head?.length) up.write(head);
      up.pipe(socket); socket.pipe(up);
    });
    up.on('error', () => socket.destroy()); socket.on('error', () => up.destroy());
  });
  return new Promise((r) => server.listen(port, '127.0.0.1', () => r(server)));
}

export async function waitHttp(url, tries = 80) {
  for (let i = 0; i < tries; i++) { try { await fetch(url); return; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  throw new Error('not up: ' + url);
}
