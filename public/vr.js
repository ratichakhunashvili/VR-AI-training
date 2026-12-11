// VR room: a small 3D room with a robot assistant. Works in a normal browser (drag to look around) and on a WebXR headset (Meta Quest Browser).
import * as THREE from 'three';
import { VRButton } from 'three/addons/webxr/VRButton.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { XRHandModelFactory } from 'three/addons/webxr/XRHandModelFactory.js';
import { createLiveSession } from '/live-client.js';

const $ = (id) => document.getElementById(id);
const canvas = $('scene');

// ---------------------------------------------------------------- renderer / camera
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.xr.enabled = true;
renderer.xr.setReferenceSpaceType('local-floor');

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x20232a);
const camera = new THREE.PerspectiveCamera(70, 1, 0.05, 30);
// The rig is where the user stands. In VR the headset moves the camera inside it.
const rig = new THREE.Group();
rig.position.set(0, 0, 0.9);
rig.add(camera);
camera.position.set(0, 1.6, 0);
scene.add(rig);

function resize() {
  const w = window.innerWidth, h = window.innerHeight;
  if (renderer.xr.isPresenting) return;
  renderer.setSize(w, h, false);
  camera.aspect = w / h; camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize); resize();

// ---------------------------------------------------------------- room
const ROOM_W = 5, ROOM_D = 5, ROOM_H = 2.8;
const mat = (color, o = {}) => new THREE.MeshStandardMaterial({ color, roughness: 0.8, metalness: 0, ...o });
const add = (parent, geo, material, x = 0, y = 0, z = 0) => { const m = new THREE.Mesh(geo, material); m.position.set(x, y, z); parent.add(m); return m; };

function canvasTexture(w, h, draw, repeat) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  draw(c.getContext('2d'), w, h);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4;
  if (repeat) { t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(...repeat); }
  return t;
}

const room = new THREE.Group(); scene.add(room);
// floor (wood planks drawn on a canvas)
const woodTex = canvasTexture(512, 512, (g, w, h) => {
  const cols = ['#a8774a', '#9c6c41', '#b0804f', '#a2724700'];
  for (let i = 0; i < 8; i++) {
    g.fillStyle = cols[i % 3]; g.fillRect(0, (h / 8) * i, w, h / 8);
    for (let k = 0; k < 40; k++) { g.fillStyle = `rgba(60,30,10,${0.03 + Math.random() * 0.05})`; g.fillRect(Math.random() * w, (h / 8) * i + Math.random() * (h / 8), 20 + Math.random() * 120, 1); }
    g.fillStyle = 'rgba(40,20,5,.45)'; g.fillRect(0, (h / 8) * i, w, 2);
    const off = (i % 2) * w / 2; g.fillRect(off, (h / 8) * i, 2, h / 8); g.fillRect(off + w / 2, (h / 8) * i, 2, h / 8);
  }
}, [3, 3]);
add(room, new THREE.PlaneGeometry(ROOM_W, ROOM_D), mat(0xffffff, { map: woodTex, roughness: 0.55 }), 0, 0, 0).rotation.x = -Math.PI / 2;
// ceiling + walls
add(room, new THREE.PlaneGeometry(ROOM_W, ROOM_D), mat(0xf3efe6), 0, ROOM_H, 0).rotation.x = Math.PI / 2;
const wallMat = mat(0xe9dfd0), accentMat = mat(0x6f8f8a);
const wallBack = add(room, new THREE.PlaneGeometry(ROOM_W, ROOM_H), accentMat, 0, ROOM_H / 2, -ROOM_D / 2);               // behind the robot
const wallFront = add(room, new THREE.PlaneGeometry(ROOM_W, ROOM_H), wallMat, 0, ROOM_H / 2, ROOM_D / 2); wallFront.rotation.y = Math.PI;
const wallLeft = add(room, new THREE.PlaneGeometry(ROOM_D, ROOM_H), wallMat, -ROOM_W / 2, ROOM_H / 2, 0); wallLeft.rotation.y = Math.PI / 2;
const wallRight = add(room, new THREE.PlaneGeometry(ROOM_D, ROOM_H), wallMat, ROOM_W / 2, ROOM_H / 2, 0); wallRight.rotation.y = -Math.PI / 2;
// baseboards
for (const [w, x, z, ry] of [[ROOM_W, 0, -ROOM_D / 2 + 0.01, 0], [ROOM_W, 0, ROOM_D / 2 - 0.01, 0], [ROOM_D, -ROOM_W / 2 + 0.01, 0, Math.PI / 2], [ROOM_D, ROOM_W / 2 - 0.01, 0, Math.PI / 2]]) {
  const b = add(room, new THREE.BoxGeometry(w, 0.12, 0.03), mat(0xfaf6ee), x, 0.06, z); b.rotation.y = ry;
}
// rug under the user and the robot
const rugTex = canvasTexture(256, 256, (g, w, h) => {
  g.fillStyle = '#2f4858'; g.fillRect(0, 0, w, h);
  g.strokeStyle = '#e8c27a'; g.lineWidth = 6; g.strokeRect(14, 14, w - 28, h - 28);
  g.strokeStyle = '#c2685b'; g.lineWidth = 3; g.strokeRect(34, 34, w - 68, h - 68);
  g.fillStyle = '#e8c27a22'; for (let i = 0; i < 6; i++) g.fillRect(50 + i * 28, 50, 14, h - 100);
});
add(room, new THREE.PlaneGeometry(2.8, 2.8), mat(0xffffff, { map: rugTex, roughness: 1 }), 0, 0.006, -0.2).rotation.x = -Math.PI / 2;

// window (right wall) with a sky view
const skyTex = canvasTexture(256, 256, (g, w, h) => {
  const gr = g.createLinearGradient(0, 0, 0, h); gr.addColorStop(0, '#6fb2f2'); gr.addColorStop(0.7, '#cfe8ff'); gr.addColorStop(1, '#8fbf7a');
  g.fillStyle = gr; g.fillRect(0, 0, w, h);
  g.fillStyle = 'rgba(255,255,255,.9)'; for (const [x, y, r] of [[60, 60, 22], [95, 54, 28], [140, 70, 20], [180, 48, 24]]) { g.beginPath(); g.arc(x, y, r, 0, 7); g.fill(); }
});
const win = new THREE.Group(); win.position.set(ROOM_W / 2 - 0.02, 1.6, -0.3); win.rotation.y = -Math.PI / 2; room.add(win);
add(win, new THREE.PlaneGeometry(1.5, 1.2), new THREE.MeshBasicMaterial({ map: skyTex }), 0, 0, 0);
for (const [w, h, x, y] of [[1.6, 0.06, 0, 0.62], [1.6, 0.06, 0, -0.62], [0.06, 1.3, -0.77, 0], [0.06, 1.3, 0.77, 0], [0.04, 1.2, 0, 0], [1.5, 0.04, 0, 0]]) add(win, new THREE.BoxGeometry(w, h, 0.06), mat(0xfaf6ee), x, y, 0.01);

// sofa (behind the user: look around to find it)
const sofa = new THREE.Group(); sofa.position.set(0, 0, ROOM_D / 2 - 0.55); sofa.rotation.y = Math.PI; room.add(sofa);
const fabric = mat(0x3d5a80, { roughness: 1 });
add(sofa, new RoundedBoxGeometry(2.0, 0.4, 0.8, 3, 0.06), fabric, 0, 0.3, 0);
add(sofa, new RoundedBoxGeometry(2.0, 0.55, 0.22, 3, 0.06), fabric, 0, 0.72, -0.3);
add(sofa, new RoundedBoxGeometry(0.2, 0.5, 0.8, 3, 0.06), fabric, -1.0, 0.45, 0);
add(sofa, new RoundedBoxGeometry(0.2, 0.5, 0.8, 3, 0.06), fabric, 1.0, 0.45, 0);
add(sofa, new RoundedBoxGeometry(0.45, 0.4, 0.14, 3, 0.05), mat(0xe8c27a, { roughness: 1 }), -0.55, 0.6, -0.05).rotation.z = 0.15;
add(sofa, new RoundedBoxGeometry(0.45, 0.4, 0.14, 3, 0.05), mat(0xc2685b, { roughness: 1 }), 0.6, 0.6, -0.05).rotation.z = -0.1;
// side table + lamp (left)
const table = new THREE.Group(); table.position.set(-2.0, 0, 1.6); room.add(table);
add(table, new THREE.CylinderGeometry(0.28, 0.28, 0.04, 24), mat(0x7a5230), 0, 0.55, 0);
add(table, new THREE.CylinderGeometry(0.03, 0.03, 0.55, 12), mat(0x4a3320), 0, 0.275, 0);
add(table, new THREE.CylinderGeometry(0.17, 0.17, 0.03, 20), mat(0x4a3320), 0, 0.015, 0);
add(table, new THREE.CylinderGeometry(0.05, 0.07, 0.12, 12), mat(0xd9d2c3), 0, 0.64, 0);
add(table, new THREE.CylinderGeometry(0.11, 0.16, 0.2, 16, 1, true), new THREE.MeshStandardMaterial({ color: 0xffe9b8, emissive: 0xffd48a, emissiveIntensity: 0.9, side: THREE.DoubleSide }), 0, 0.82, 0);
// bookshelf (left wall)
const shelf = new THREE.Group(); shelf.position.set(-ROOM_W / 2 + 0.2, 0, -0.9); shelf.rotation.y = Math.PI / 2; room.add(shelf);
const wood = mat(0x6b4a2b);
add(shelf, new THREE.BoxGeometry(1.4, 1.9, 0.04), wood, 0, 0.95, -0.17);
for (const x of [-0.69, 0.69]) add(shelf, new THREE.BoxGeometry(0.04, 1.9, 0.36), wood, x, 0.95, 0);
for (const y of [0.02, 0.55, 1.08, 1.62, 1.88]) add(shelf, new THREE.BoxGeometry(1.4, 0.04, 0.36), wood, 0, y, 0);
const bookCols = [0xc2685b, 0xe8c27a, 0x3d5a80, 0x6f8f8a, 0x8d6a9f, 0xd9d2c3];
for (const y of [0.04, 0.57, 1.1]) { let x = -0.6; while (x < 0.6) { const w = 0.04 + Math.random() * 0.04, h = 0.28 + Math.random() * 0.15; add(shelf, new THREE.BoxGeometry(w, h, 0.22), mat(bookCols[(Math.random() * bookCols.length) | 0]), x + w / 2, y + h / 2, 0.02); x += w + 0.005; } }
// plant (corner)
const plant = new THREE.Group(); plant.position.set(2.0, 0, -2.0); room.add(plant);
add(plant, new THREE.CylinderGeometry(0.2, 0.15, 0.35, 16), mat(0xb5654a), 0, 0.175, 0);
for (let i = 0; i < 9; i++) { const l = add(plant, new THREE.SphereGeometry(0.13 + Math.random() * 0.06, 10, 8), mat(0x3f8f4f, { roughness: 0.9 }), (Math.random() - 0.5) * 0.35, 0.55 + Math.random() * 0.6, (Math.random() - 0.5) * 0.35); l.scale.y = 1.4; }
// framed picture + wall clock on the front wall (behind the user)
add(room, new THREE.BoxGeometry(0.9, 0.6, 0.04), mat(0x3a2a1a), 1.2, 1.7, ROOM_D / 2 - 0.02);
add(room, new THREE.PlaneGeometry(0.8, 0.5), new THREE.MeshBasicMaterial({ map: skyTex }), 1.2, 1.7, ROOM_D / 2 - 0.045).rotation.y = Math.PI;
// pendant lamp + lights
add(room, new THREE.CylinderGeometry(0.008, 0.008, 0.5, 6), mat(0x222222), 0, ROOM_H - 0.25, -0.9);
add(room, new THREE.SphereGeometry(0.09, 20, 14), new THREE.MeshStandardMaterial({ color: 0xfff1d0, emissive: 0xffe3a8, emissiveIntensity: 1.2 }), 0, ROOM_H - 0.55, -0.9);
scene.add(new THREE.HemisphereLight(0xfff4e0, 0x6b5a48, 1.5));
const sun = new THREE.DirectionalLight(0xfff0d8, 1.4); sun.position.set(4, 3, -1); scene.add(sun);
const lamp = new THREE.PointLight(0xffd9a0, 4, 9, 1.6); lamp.position.set(0, ROOM_H - 0.8, -0.6); scene.add(lamp);
const spot = new THREE.PointLight(0xffffff, 2.2, 5, 1.5); spot.position.set(0, 1.9, -0.2); scene.add(spot);

// ---------------------------------------------------------------- robot
const FACES = ['neutral', 'blink', 'mouth-o', 'mouth-ah', 'mouth-e', 'listening', 'thinking', 'smile'];
const loader = new THREE.TextureLoader();
const faceTex = {};
for (const n of FACES) { const t = loader.load(`/assets/mascots/custom/frames/${n}.png`); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4; faceTex[n] = t; }
const faceMat = new THREE.MeshBasicMaterial({ map: faceTex.neutral, transparent: true });

const robot = new THREE.Group(); robot.position.set(0, 0, -1.4); scene.add(robot);
const white = mat(0xf4f6f8, { roughness: 0.35 }), grey = mat(0x8a9099, { roughness: 0.5, metalness: 0.3 }), dark = mat(0x14171c, { roughness: 0.4 });
add(robot, new THREE.CylinderGeometry(0.3, 0.33, 0.07, 32), grey, 0, 0.035, 0);
add(robot, new THREE.CapsuleGeometry(0.2, 0.38, 6, 20), white, 0, 0.58, 0);
add(robot, new THREE.CylinderGeometry(0.205, 0.205, 0.03, 24), grey, 0, 0.5, 0).scale.z = 1;
const chest = add(robot, new THREE.PlaneGeometry(0.16, 0.06), new THREE.MeshBasicMaterial({ color: 0x1f78d1 }), 0, 0.7, 0.198);
add(robot, new THREE.CylinderGeometry(0.06, 0.07, 0.12, 14), grey, 0, 1.0, 0);
const head = new THREE.Group(); head.position.set(0, 1.28, 0); robot.add(head);
add(head, new RoundedBoxGeometry(0.52, 0.48, 0.36, 5, 0.09), white, 0, 0, 0);
add(head, new RoundedBoxGeometry(0.42, 0.42, 0.03, 4, 0.05), dark, 0, 0, 0.18);
const face = add(head, new THREE.PlaneGeometry(0.4, 0.4), faceMat, 0, 0, 0.197);
for (const s of [-1, 1]) { const ear = add(head, new THREE.CylinderGeometry(0.07, 0.07, 0.05, 18), grey, s * 0.285, 0, 0); ear.rotation.z = Math.PI / 2; add(head, new THREE.TorusGeometry(0.045, 0.01, 8, 18), new THREE.MeshBasicMaterial({ color: 0x1f78d1 }), s * 0.312, 0, 0).rotation.y = Math.PI / 2; }
add(head, new THREE.CylinderGeometry(0.012, 0.012, 0.16, 8), grey, 0, 0.32, 0);
const bulbMat = new THREE.MeshStandardMaterial({ color: 0x888888, emissive: 0x888888, emissiveIntensity: 1 });
add(head, new THREE.SphereGeometry(0.035, 16, 12), bulbMat, 0, 0.41, 0);
const arms = [];
for (const s of [-1, 1]) {
  const sh = new THREE.Group(); sh.position.set(s * 0.27, 0.8, 0); robot.add(sh);
  add(sh, new THREE.SphereGeometry(0.06, 14, 10), grey, 0, 0, 0);
  const arm = add(sh, new THREE.CapsuleGeometry(0.045, 0.3, 4, 12), white, s * 0.02, -0.2, 0);
  add(sh, new THREE.SphereGeometry(0.06, 14, 10), grey, s * 0.02, -0.43, 0);
  arms.push(sh);
}
robot.traverse((o) => { if (o.isMesh && o.material === white) o.castShadow = false; });

// ---------------------------------------------------------------- subtitles above the robot
const labelCanvas = document.createElement('canvas'); labelCanvas.width = 1024; labelCanvas.height = 320;
const labelTex = new THREE.CanvasTexture(labelCanvas); labelTex.colorSpace = THREE.SRGBColorSpace; labelTex.anisotropy = 4;
const label = new THREE.Mesh(new THREE.PlaneGeometry(1.6, 0.5), new THREE.MeshBasicMaterial({ map: labelTex, transparent: true, depthWrite: false }));
label.position.set(0, 2.1, -1.4); scene.add(label);
const FONT = '"Noto Sans Georgian", "Instrument Sans", system-ui, sans-serif';
function wrap(g, text, maxW, maxLines) {
  const words = text.split(/\s+/).filter(Boolean), lines = []; let cur = '';
  for (const w of words) { const t = cur ? cur + ' ' + w : w; if (g.measureText(t).width > maxW && cur) { lines.push(cur); cur = w; } else cur = t; }
  if (cur) lines.push(cur);
  return lines.length > maxLines ? ['…' + lines.slice(-maxLines).join(' ').slice(-maxLines * 38)].flatMap((s) => wrap(g, s, maxW, maxLines)).slice(-maxLines) : lines;
}
let labelKey = '';
function drawLabel(status, text) {
  const key = status + '|' + text; if (key === labelKey) return; labelKey = key;
  const g = labelCanvas.getContext('2d'), W = labelCanvas.width, H = labelCanvas.height;
  g.clearRect(0, 0, W, H);
  g.font = `500 40px ${FONT}`;
  const lines = text ? wrap(g, text, W - 100, 3) : [];
  const bgH = 84 + (lines.length ? lines.length * 58 + 10 : 0), top = H - 8 - bgH;
  g.fillStyle = 'rgba(20,23,28,.78)'; g.beginPath(); g.roundRect(8, top, W - 16, bgH, 36); g.fill();
  g.fillStyle = '#9fc9ff'; g.font = `600 34px ${FONT}`; g.textAlign = 'center'; g.fillText(status, W / 2, top + 56);
  g.fillStyle = '#fff'; g.font = `500 40px ${FONT}`;
  lines.forEach((l, i) => g.fillText(l, W / 2, top + 116 + i * 58));
  labelTex.needsUpdate = true;
}

// ---------------------------------------------------------------- state shared by the page and the scene
let session = null;
let phase = 'idle', statusText = 'Ready', aiLine = '', muted = false, lang = 'ka';
let faceName = 'neutral', faceChanges = 0, lastFaceAt = 0, blinkUntil = 0, nextBlink = 2500, smileUntil = 0;
const setFace = (n) => { if (n !== faceName) { faceName = n; faceMat.map = faceTex[n]; faceChanges++; } };
const PHASE_TEXT = { idle: 'Say hello after pressing Start', connecting: 'Connecting…', listening: 'Listening…', thinking: 'Thinking…', speaking: 'Speaking…', ended: 'Session ended', error: 'Problem' };

// ---------------------------------------------------------------- VR panel (Mute / End / Start) pressed with a controller or a hand pinch
const PW = 512, PH = 256;
const panelCanvas = document.createElement('canvas'); panelCanvas.width = PW; panelCanvas.height = PH;
const panelTex = new THREE.CanvasTexture(panelCanvas); panelTex.colorSpace = THREE.SRGBColorSpace; panelTex.anisotropy = 4;
const panel = new THREE.Mesh(new THREE.PlaneGeometry(0.5, 0.25), new THREE.MeshBasicMaterial({ map: panelTex, transparent: true }));
panel.position.set(0.55, 1.05, -0.35); panel.rotation.set(-0.35, -0.55, 0); rig.add(panel);
let hoverBtn = null, panelKey = '';
const buttons = () => (session?.state.live
  ? [{ id: 'mute', x: 24, y: 120, w: 224, h: 100, label: muted ? 'Unmute' : 'Mute', hot: muted }, { id: 'end', x: 264, y: 120, w: 224, h: 100, label: 'End', danger: true }]
  : [{ id: 'start', x: 24, y: 120, w: 464, h: 100, label: session && phase === 'connecting' ? 'Connecting…' : 'Start talking', primary: true }]);
function drawPanel() {
  const key = [phase, muted, hoverBtn, session?.state.live].join('|'); if (key === panelKey) return; panelKey = key;
  const g = panelCanvas.getContext('2d'); g.clearRect(0, 0, PW, PH);
  g.fillStyle = 'rgba(20,23,28,.88)'; g.beginPath(); g.roundRect(0, 0, PW, PH, 28); g.fill();
  g.fillStyle = '#9fc9ff'; g.font = `600 34px ${FONT}`; g.textAlign = 'center'; g.fillText(muted ? 'Muted' : PHASE_TEXT[phase] || '', PW / 2, 70);
  for (const b of buttons()) {
    g.fillStyle = b.primary ? '#005590' : b.danger ? '#7a1f1f' : b.hot ? '#8a5a00' : '#3b4048';
    if (hoverBtn === b.id) g.fillStyle = b.primary ? '#1a78c2' : b.danger ? '#b03030' : '#5a616b';
    g.beginPath(); g.roundRect(b.x, b.y, b.w, b.h, 24); g.fill();
    g.fillStyle = '#fff'; g.font = `600 40px ${FONT}`; g.fillText(b.label, b.x + b.w / 2, b.y + 64);
  }
  panelTex.needsUpdate = true;
}
const ray = new THREE.Raycaster(), tmpM = new THREE.Matrix4();
function hitPanel(ctrl) {
  tmpM.identity().extractRotation(ctrl.matrixWorld);
  ray.ray.origin.setFromMatrixPosition(ctrl.matrixWorld); ray.ray.direction.set(0, 0, -1).applyMatrix4(tmpM);
  const hit = ray.intersectObject(panel, false)[0];
  if (!hit?.uv) return { dist: 3, btn: null };
  const x = hit.uv.x * PW, y = (1 - hit.uv.y) * PH;
  const b = buttons().find((q) => x >= q.x && x <= q.x + q.w && y >= q.y && y <= q.y + q.h);
  return { dist: hit.distance, btn: b?.id || null };
}
function press(id) {
  if (id === 'start') startSession();
  else if (id === 'mute') toggleMute();
  else if (id === 'end') endSession();
}

// controllers + hands (no downloaded models)
const handFactory = new XRHandModelFactory();
const controllers = [];
for (let i = 0; i < 2; i++) {
  const c = renderer.xr.getController(i);
  const rayLine = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(0, 0, -1)]), new THREE.LineBasicMaterial({ color: 0x9fc9ff }));
  rayLine.scale.z = 0.6; c.add(rayLine); c.userData.rayLine = rayLine;
  const body = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.022, 0.12, 12), mat(0x30343b)); body.rotation.x = Math.PI / 2; body.position.z = 0.04; c.add(body); c.userData.body = body;
  c.addEventListener('selectstart', () => { const h = hitPanel(c); if (h.btn) press(h.btn); });
  c.addEventListener('connected', (e) => { const isHand = Boolean(e.data?.hand); body.visible = !isHand; });
  rig.add(c); controllers.push(c);
  const hand = renderer.xr.getHand(i); hand.add(handFactory.createHandModel(hand, 'spheres')); rig.add(hand);
}

// ---------------------------------------------------------------- look around on a normal screen
let yaw = 0, pitch = -0.1, dragging = false, lastX = 0, lastY = 0;
canvas.addEventListener('pointerdown', (e) => { dragging = true; lastX = e.clientX; lastY = e.clientY; canvas.setPointerCapture(e.pointerId); });
canvas.addEventListener('pointerup', () => { dragging = false; });
canvas.addEventListener('pointermove', (e) => {
  if (!dragging || renderer.xr.isPresenting) return;
  yaw += (e.clientX - lastX) * 0.005; pitch = Math.max(-1.2, Math.min(1.2, pitch + (e.clientY - lastY) * 0.005)); lastX = e.clientX; lastY = e.clientY;
});

// ---------------------------------------------------------------- walking (keyboard, VR thumbsticks) with collision
const WALK = 1.7, RUN = 3.0, PLAYER_R = 0.28, HALF_W = ROOM_W / 2, HALF_D = ROOM_D / 2;
const OBSTACLES = [
  { c: true, x: 0, z: -1.4, r: 0.36 },                       // robot
  { c: true, x: -2.0, z: 1.6, r: 0.3 },                      // side table
  { c: true, x: 2.0, z: -2.0, r: 0.3 },                      // plant
  { x0: -1.1, x1: 1.1, z0: 1.5, z1: ROOM_D / 2 },            // sofa
  { x0: -ROOM_W / 2, x1: -2.0, z0: -1.65, z1: -0.15 },       // bookshelf
];
function blocked(x, z) {
  if (x < -HALF_W + PLAYER_R || x > HALF_W - PLAYER_R || z < -HALF_D + PLAYER_R || z > HALF_D - PLAYER_R) return true;
  for (const o of OBSTACLES) {
    if (o.c) { if (Math.hypot(x - o.x, z - o.z) < o.r + PLAYER_R) return true; }
    else if (x > o.x0 - PLAYER_R && x < o.x1 + PLAYER_R && z > o.z0 - PLAYER_R && z < o.z1 + PLAYER_R) return true;
  }
  return false;
}
const headPos = new THREE.Vector3(), dirV = new THREE.Vector3();
function moveBy(dx, dz) { // slides along walls and furniture instead of stopping dead
  rig.updateMatrixWorld(true); camera.getWorldPosition(headPos);
  if (!blocked(headPos.x + dx, headPos.z + dz)) { rig.position.x += dx; rig.position.z += dz; }
  else if (!blocked(headPos.x + dx, headPos.z)) rig.position.x += dx;
  else if (!blocked(headPos.x, headPos.z + dz)) rig.position.z += dz;
}
function snapTurn(angle) { // rotate the rig around the user's head so they don't swing sideways
  rig.updateMatrixWorld(true); camera.getWorldPosition(headPos); const bx = headPos.x, bz = headPos.z;
  rig.rotation.y += angle; rig.updateMatrixWorld(true); camera.getWorldPosition(headPos);
  rig.position.x += bx - headPos.x; rig.position.z += bz - headPos.z;
}
const keys = new Set();
const typing = (e) => /^(INPUT|TEXTAREA|SELECT)$/.test(e.target?.tagName || '');
window.addEventListener('keydown', (e) => { if (typing(e) || e.ctrlKey || e.metaKey || e.altKey) return; const k = e.key.toLowerCase(); if (['w', 'a', 's', 'd', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright', 'shift'].includes(k)) { keys.add(k); if (k.startsWith('arrow')) e.preventDefault(); } });
window.addEventListener('keyup', (e) => keys.delete(e.key.toLowerCase()));
window.addEventListener('blur', () => keys.clear());
let snapLatch = false;
function locomotion(dt) {
  let fwd = 0, side = 0, speed = WALK;
  if (keys.has('w') || keys.has('arrowup')) fwd += 1;
  if (keys.has('s') || keys.has('arrowdown')) fwd -= 1;
  if (keys.has('d') || keys.has('arrowright')) side += 1;
  if (keys.has('a') || keys.has('arrowleft')) side -= 1;
  if (keys.has('shift')) speed = RUN;
  const xr = renderer.xr.isPresenting ? renderer.xr.getSession() : null;
  if (xr) for (const src of xr.inputSources) { // Quest controllers: left stick walks, right stick snap-turns
    const gp = src.gamepad; if (!gp || gp.axes.length < 4) continue;
    const ax = gp.axes[2], ay = gp.axes[3];
    if (src.handedness === 'left') { if (Math.abs(ax) > 0.15) side += ax; if (Math.abs(ay) > 0.15) fwd -= ay; }
    else if (src.handedness === 'right') { if (Math.abs(ax) > 0.7 && !snapLatch) { snapLatch = true; snapTurn(-Math.sign(ax) * Math.PI / 6); } else if (Math.abs(ax) < 0.3) snapLatch = false; }
  }
  if (!fwd && !side) return;
  const len = Math.hypot(fwd, side) || 1; fwd /= Math.max(1, len); side /= Math.max(1, len);
  // walk where you are looking (headset yaw in VR, view yaw on a screen)
  camera.getWorldDirection(dirV); dirV.y = 0; if (dirV.lengthSq() < 1e-6) dirV.set(0, 0, -1); dirV.normalize();
  moveBy((dirV.x * fwd - dirV.z * side) * speed * dt, (dirV.z * fwd + dirV.x * side) * speed * dt);
}

// ---------------------------------------------------------------- animation
const antenna = { idle: 0x888888, connecting: 0xe0a100, listening: 0x2e9e5b, thinking: 0xe0a100, speaking: 0x1f78d1, ended: 0x888888, error: 0xba1a1a };
const tmpV = new THREE.Vector3();
let frames = 0, headYaw = 0;
const clock = new THREE.Clock();
function animate() {
  const dt = Math.min(clock.getDelta(), 0.1), t = clock.elapsedTime, now = performance.now();
  frames++;
  if (!renderer.xr.isPresenting) { camera.rotation.set(pitch, 0, 0, 'YXZ'); rig.rotation.y = yaw; }
  locomotion(dt);

  // face selection
  const level = session ? session.level() : 0;
  let want = 'neutral';
  if (phase === 'speaking') {
    if (level < 0.035) want = 'neutral';
    else { const k = Math.floor(now / 95) % 4; want = level > 0.18 ? (k % 2 ? 'mouth-ah' : 'mouth-e') : (k % 2 ? 'mouth-o' : 'mouth-e'); }
  } else if (phase === 'listening') want = 'listening';
  else if (phase === 'thinking' || phase === 'connecting') want = 'thinking';
  else if (now < smileUntil) want = 'smile';
  if (phase !== 'speaking' && phase !== 'thinking' && phase !== 'listening') { if (now > nextBlink) { blinkUntil = now + 140; nextBlink = now + 2500 + Math.random() * 3500; if (Math.random() < 0.3) smileUntil = now + 1500; } if (now < blinkUntil) want = 'blink'; }
  else if (now > nextBlink) { blinkUntil = now + 140; nextBlink = now + 2500 + Math.random() * 3500; }
  if (phase !== 'speaking' && now < blinkUntil) want = 'blink';
  if (want !== faceName && now - lastFaceAt > 70) { setFace(want); lastFaceAt = now; }

  // body language
  camera.getWorldPosition(tmpV);
  const target = THREE.MathUtils.clamp(Math.atan2(tmpV.x - robot.position.x, tmpV.z - robot.position.z), -1.1, 1.1);
  headYaw += (target - headYaw) * Math.min(1, dt * 4);
  head.rotation.y = headYaw;
  head.rotation.z = phase === 'thinking' ? 0.14 : phase === 'listening' ? 0.05 : 0;
  head.rotation.x = phase === 'speaking' ? Math.sin(t * 9) * 0.04 * Math.min(1, level * 4) : 0;
  head.position.y = 1.28 + Math.sin(t * 1.6) * 0.006;
  const sw = phase === 'speaking' ? 0.25 + level * 0.9 : 0.04;
  arms[0].rotation.z = -0.12 - Math.sin(t * 5) * sw * 0.5; arms[1].rotation.z = 0.12 + Math.sin(t * 5 + 1.7) * sw * 0.5;
  arms[0].rotation.x = phase === 'speaking' ? Math.sin(t * 4) * sw * 0.4 : 0; arms[1].rotation.x = phase === 'speaking' ? Math.cos(t * 4) * sw * 0.4 : 0;
  const col = antenna[phase] ?? 0x888888, pulse = phase === 'thinking' || phase === 'connecting' ? 0.6 + 0.4 * Math.sin(t * 6) : 1;
  bulbMat.color.setHex(col); bulbMat.emissive.setHex(col); bulbMat.emissiveIntensity = pulse * 1.4; chest.material.color.setHex(col);

  // label faces the user
  label.position.set(robot.position.x, 1.85 + 0.25, robot.position.z);
  label.rotation.y = Math.atan2(tmpV.x - label.position.x, tmpV.z - label.position.z);
  drawLabel(muted ? 'Muted' : statusText, aiLine);

  // panel interaction feedback
  let hb = null;
  if (renderer.xr.isPresenting) for (const c of controllers) { const h = hitPanel(c); c.userData.rayLine.scale.z = h.btn || h.dist < 3 ? h.dist : 0.6; if (h.btn) hb = h.btn; }
  hoverBtn = hb; panel.visible = renderer.xr.isPresenting; drawPanel();

  renderer.render(scene, camera);
}
renderer.setAnimationLoop(animate);

// ---------------------------------------------------------------- page UI + session
const logEl = $('log'); let curAi = null;
function addLog(role, text) {
  if (role === 'AI') { if (!curAi) { const li = document.createElement('li'); li.innerHTML = '<b>Robot</b><span></span>'; logEl.append(li); curAi = li.lastChild; } curAi.textContent += text; }
  else { curAi = null; const li = document.createElement('li'); li.className = 'me'; li.innerHTML = '<b>You</b><span></span>'; li.lastChild.textContent = text; logEl.append(li); }
  logEl.scrollTop = logEl.scrollHeight;
}
function showNotice(msg, err = false) { const n = $('notice'); n.hidden = !msg; n.textContent = msg || ''; n.className = 'note' + (err ? ' err' : ''); }
function renderUi() {
  const live = Boolean(session?.state.live), starting = Boolean(session) && !live && phase === 'connecting';
  $('setup').hidden = live || starting; $('live').hidden = !(live || starting);
  document.querySelectorAll('.seg-btn').forEach((b) => (b.disabled = live || starting));
  $('langKa').setAttribute('aria-pressed', String(lang === 'ka')); $('langEn').setAttribute('aria-pressed', String(lang === 'en'));
  $('muteBtn').setAttribute('aria-pressed', String(muted)); $('muteBtn').textContent = muted ? 'Unmute' : 'Mute';
  $('status').dataset.phase = phase; $('statusText').textContent = muted ? 'Muted — the robot can’t hear you' : statusText;
}
let prevPhase = '', aiStale = true;
function startSession() {
  if (session && !['ended', 'error'].includes(phase)) return;
  muted = false; aiLine = ''; curAi = null; logEl.replaceChildren(); showNotice('');
  session = createLiveSession({
    mode: 'assistant', language: lang, extra: $('fExtra').value.trim(), voice: $('fVoice').value,
    onPhase(p, text) {
      if (prevPhase === 'speaking' && p !== 'speaking') aiStale = true; // the next AI words start a new subtitle
      prevPhase = p; phase = p; statusText = text || PHASE_TEXT[p] || p; renderUi();
    },
    onText(role, text) { if (role === 'AI') { if (aiStale) { aiLine = ''; curAi = null; aiStale = false; } aiLine += text; } else aiStale = true; addLog(role, text); },
    onMeter(rms, speaking) { const f = $('meterFill'); f.style.width = Math.min(100, Math.round(rms * 600)) + '%'; f.style.background = speaking ? '#2e9e5b' : '#8a9099'; },
    onMuted(m) { muted = m; renderUi(); },
    onNotice(m) { showNotice(m); },
    onAudioBlocked() { showNotice('The browser is blocking audio. Click anywhere on the page once, and make sure the tab is not muted.', true); window.addEventListener('pointerdown', () => { showNotice(''); }, { once: true }); },
    onEnd(reason, message) { muted = false; renderUi(); if (reason === 'error') showNotice(message || 'The session stopped.', true); else showNotice('Session ended. Microphone released.'); },
  });
  renderUi();
  session.start().then(renderUi);
}
function toggleMute() { if (session?.state.live) session.mute(!muted); }
function endSession() { session?.end(); }

$('startBtn').addEventListener('click', startSession);
$('muteBtn').addEventListener('click', toggleMute);
$('endBtn').addEventListener('click', endSession);
$('langKa').addEventListener('click', () => { lang = 'ka'; renderUi(); });
$('langEn').addEventListener('click', () => { lang = 'en'; renderUi(); });
$('sayForm').addEventListener('submit', (e) => {
  e.preventDefault(); const text = $('sayInput').value.trim(); if (!text || !session?.state.live) return;
  addLog('You', text); aiStale = true; session.say(text); $('sayInput').value = '';
});
window.addEventListener('pagehide', () => session?.end());

// Enter VR button, only when the browser really supports immersive VR
(async () => {
  const note = $('xrNote');
  try {
    const ok = navigator.xr && (await navigator.xr.isSessionSupported('immersive-vr'));
    if (ok) {
      const btn = VRButton.createButton(renderer, { optionalFeatures: ['hand-tracking'] });
      $('xrSlot').append(btn); note.textContent = 'VR headset detected. Start talking first, then press Enter VR. In VR, use the panel beside you for Mute / End.';
    } else if (!window.isSecureContext) {
      note.textContent = 'VR needs a secure https:// address. See the README (npm run tunnel) to open this page on your headset.';
    } else {
      note.textContent = 'No VR headset available in this browser. Open this page in the Meta Quest Browser to enter VR (see README: npm run tunnel). You can still look around and talk to the robot here.';
    }
  } catch { note.textContent = 'VR is not available in this browser.'; }
})();
renderer.xr.addEventListener('sessionstart', () => { rig.rotation.y = 0; camera.rotation.set(0, 0, 0); camera.position.set(0, 0, 0); renderUi(); }); // the headset supplies the camera pose
renderer.xr.addEventListener('sessionend', () => { camera.position.set(0, 1.6, 0); camera.rotation.set(pitch, 0, 0, 'YXZ'); renderUi(); });

window.__vr = {
  state: () => ({ phase, face: faceName, faceChanges, frames, presenting: renderer.xr.isPresenting, live: Boolean(session?.state.live), muted, aiLine, session: session?.state || null, yaw, pitch, pos: { x: +rig.position.x.toFixed(2), z: +rig.position.z.toFixed(2) } }),
  get events() { return session?.events || []; },
  blockedAt: (x, z) => blocked(x, z),
};
renderUi();
