// npm run vendor — copy the parts of Three.js that the VR page uses into public/vendor/three/.
// The copies are committed, so the page works on any host (Vercel serves public/ from its CDN and has no node_modules at run time).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'node_modules', 'three');
const out = path.join(root, 'public', 'vendor', 'three');
const entries = [
  'build/three.module.js',
  'examples/jsm/webxr/VRButton.js',
  'examples/jsm/webxr/XRHandModelFactory.js',
  'examples/jsm/geometries/RoundedBoxGeometry.js',
];
if (!fs.existsSync(src)) { console.error('three is not installed. Run npm install first.'); process.exit(1); }

const seen = new Set();
const queue = [...entries];
while (queue.length) {
  const rel = queue.shift();
  if (seen.has(rel)) continue;
  seen.add(rel);
  const text = fs.readFileSync(path.join(src, rel), 'utf8');
  for (const m of text.matchAll(/from\s+['"](\.{1,2}\/[^'"]+)['"]/g)) queue.push(path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1])));
}
fs.mkdirSync(out, { recursive: true });
let bytes = 0;
for (const rel of [...seen].sort()) {
  const to = path.join(out, rel);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(path.join(src, rel), to);
  bytes += fs.statSync(to).size;
}
fs.copyFileSync(path.join(src, 'LICENSE'), path.join(out, 'LICENSE'));
const version = JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8')).version;
fs.writeFileSync(path.join(out, 'VERSION.txt'), `three@${version} (MIT). Copied by npm run vendor.\n`);
console.log(`Copied ${seen.size} files (${(bytes / 1e6).toFixed(1)} MB) from three@${version} to public/vendor/three/`);
