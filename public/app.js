import { startMic, createPlayer, b64FromBuffer } from './audio.js';

const $ = (id) => document.getElementById(id);
const q = new URLSearchParams(location.search);
const num = (k, d) => (q.has(k) && Number.isFinite(+q.get(k)) ? +q.get(k) : d);

// Lecturer timing. Defaults follow the brief (20 s timer); URL params exist so tests can run fast.
const cfg = {
  timerS: num('timer', 20),            // starts when the lecturer begins explaining
  pauseMs: num('pause', 1500),         // silence that counts as a natural pause
  handDwellMs: num('dwell', 1400),     // the hand stays visibly up at least this long before asking
  transcriptWaitMs: num('twait', 3500),// how long to wait for the transcript of what was just said
  answerPauseMs: num('answerPause', 2500),
  answerTimeoutMs: num('answerTimeout', 30000),
  minSpeechMs: num('minSpeech', 6000), // speech needed before a question is meaningful
  speechRms: num('rms', 0.012),        // minimum level; the real threshold adapts to room noise
  askTimeoutMs: num('askTimeout', 15000),
};

// ---------- event log (also exposed for tests) ----------
const events = [];
const t0 = performance.now();
function logEvent(name, extra = {}) {
  events.push({ t: Math.round(performance.now() - t0), name, ...extra });
  console.debug('[practice]', name, extra);
}

const MODES = {
  lecturer: { title: 'Lecturer practice', desc: 'You are the lecturer. Start explaining: 20 seconds later the AI student raises its hand and asks one short question at your next natural pause.' },
  waiter: { title: 'Waiter practice', desc: 'You are the waiter. Load the restaurant’s website so the AI guest asks about its real menu, or skip it for a general guest.', site: 'Restaurant website', ph: 'https://restaurant.example.com' },
  hotel: { title: 'Hotel reception practice', desc: 'You are the receptionist. Load the hotel’s website so the guest asks about this property, or skip it for a general guest.', site: 'Hotel website', ph: 'https://hotel.example.com' },
  interview: { title: 'Job interview practice', desc: 'You are the candidate. The AI interviewer asks realistic questions for the role and follows up on your answers.' },
  sales: { title: 'Sales pitch practice', desc: 'You are the salesperson. The AI plays your prospect and raises realistic objections based on what you actually say.' },
  custom: { title: 'Custom practice', desc: 'Define the situation, both roles and what you want to practise, then start the conversation.' },
};

// Role mascots (public/assets/mascots/<folder>/animations/<state>.png — animated PNGs from the role pack)
const MASCOT_DIR = { lecturer: 'lecturer', waiter: 'waiter', hotel: 'receptionist', interview: 'interview', sales: 'sales', custom: 'custom' };
const MASCOT_ANIM = { idle: 'idle', setup: 'idle', connecting: 'idle', ended: 'idle', error: 'idle', listening: 'listening', thinking: 'thinking', speaking: 'talking', hand: 'hand-raise' };
let mascotKey = '';
function setMascot(phase) {
  const img = $('mascotImg');
  if (!img) return;
  const dir = MASCOT_DIR[S.mode];
  const anim = MASCOT_ANIM[phase] || 'idle';
  const key = dir + '/' + anim;
  if (key === mascotKey) return;
  mascotKey = key;
  // hand-raise plays once and holds its last frame; the cache-buster restarts it every time
  img.src = `/assets/mascots/${dir}/animations/${anim}.png` + (anim === 'hand-raise' ? '?r=' + Date.now() : '');
  img.dataset.anim = anim;
  $('char').dataset.role = dir;
}
function preloadMascots() {
  for (const anim of ['idle', 'listening', 'thinking', 'talking', 'hand-raise']) new Image().src = `/assets/mascots/${MASCOT_DIR[S.mode]}/animations/${anim}.png`;
}

const S = {
  mode: 'lecturer', lang: 'ka', cfg: { model: '', hasKey: false, mock: false },
  phase: 'setup', preview: null,
  live: false, connecting: false, ending: false, muted: false,
  ws: null, mic: null, player: null,
  camStream: null, camTimer: null,
  lastSpeechAt: 0, speechMs: 0,
  aiTurnDone: false, aiBusy: false, discard: false, bubble: '',
  transcript: [], lastQuestionAt: 0,
  sites: { waiter: null, hotel: null }, siteInputs: {}, siteLoading: false,
  lec: { stage: 'idle', dueAt: 0, handAt: 0, pauseAt: 0, audioStarted: false, askedAt: 0, answered: false, answerStartedAt: 0, resumeSince: 0 },
  tick: null, endTimer: null, streaming: false, floor: undefined,
};

// ---------- rendering ----------
const STATUS = {
  setup: 'Ready to practice', connecting: 'Connecting…', listening: 'Listening…', thinking: 'Thinking…',
  speaking: 'Speaking…', hand: 'Hand raised — waiting for a pause', ended: 'Practice ended',
};
const CHAR_STATE = { setup: 'idle', connecting: 'idle', listening: 'listening', thinking: 'thinking', speaking: 'speaking', hand: 'hand', ended: 'idle', error: 'idle' };

function statusLabel(phase) {
  if (S.ending) return phase === 'speaking' ? 'Giving you feedback…' : 'Preparing your feedback…';
  if (phase === 'listening') {
    if (S.muted) return 'Muted — the AI can’t hear you';
    if (S.mode === 'lecturer') return S.lec.stage === 'wait_speech' ? 'Listening — start explaining' : 'Listening — keep explaining';
  }
  if (phase === 'thinking' && S.mode === 'lecturer') return 'Thinking of a question…';
  if (phase === 'speaking' && S.mode === 'lecturer') return 'Student is asking a question';
  return STATUS[phase];
}

function setPhase(phase, text) {
  S.phase = phase;
  $('char').dataset.state = CHAR_STATE[phase] || 'idle';
  setMascot(phase);
  $('status').dataset.phase = phase;
  $('statusText').textContent = text || statusLabel(phase);
  logEvent('phase:' + phase);
}

function showNotice(msg, isErr = false) {
  const n = $('notice');
  if (!msg) { n.hidden = true; return; }
  n.textContent = msg; n.className = 'notice' + (isErr ? ' err' : ''); n.hidden = false;
}

const busy = () => S.live || S.connecting || S.ending;

function renderMode() {
  const m = MODES[S.mode];
  $('title').textContent = m.title;
  $('desc').textContent = m.desc;
  document.querySelectorAll('.tab').forEach((t) => t.setAttribute('aria-selected', String(t.dataset.mode === S.mode)));
  $('stage').setAttribute('aria-labelledby', 'tab-' + S.mode);
  $('setupPanel').hidden = busy();
  $('g-site').hidden = !m.site;
  $('g-interview').hidden = S.mode !== 'interview';
  $('g-sales').hidden = S.mode !== 'sales';
  $('g-custom').hidden = S.mode !== 'custom';
  if (m.site) { $('siteLabel').textContent = m.site; $('siteUrl').placeholder = m.ph; }
  $('formError').hidden = true;
  setMascot(S.phase); preloadMascots();
}

function renderLang() {
  $('langKa').setAttribute('aria-pressed', String(S.lang === 'ka'));
  $('langEn').setAttribute('aria-pressed', String(S.lang === 'en'));
  const chip = $('langChip');
  chip.textContent = S.lang === 'ka' ? 'ქართული' : 'English';
  chip.lang = S.lang;
}

function renderControls() {
  const b = busy();
  $('barSetup').hidden = b;
  $('barLive').hidden = !b;
  $('setupPanel').hidden = b;
  $('sayForm').hidden = !(S.live && !S.ending);
  document.querySelectorAll('.tab, .seg-btn, .pv').forEach((el) => (el.disabled = b));
  $('startLabel').textContent = S.phase === 'ended' ? 'Practice again' : 'Start practice';
  const camOn = Boolean(S.camStream);
  for (const id of ['camBtnSetup', 'camBtnLive']) $(id).querySelector('span').textContent = camOn ? 'Turn off camera' : 'Turn on camera';
  $('muteBtn').setAttribute('aria-pressed', String(S.muted));
  $('muteLabel').textContent = S.muted ? 'Unmute' : 'Mute';
  $('muteSlash').toggleAttribute('hidden', !S.muted);
  $('muteBtn').disabled = S.ending || S.connecting;
  $('camBtnLive').disabled = S.ending;
  $('endLabel').textContent = S.ending ? 'Skip feedback' : 'End practice';
  const sharing = camOn && S.live && !S.ending;
  $('liveInfo').textContent = S.ending ? 'Mic and camera released' : S.connecting ? 'Connecting…' : (S.muted ? 'Live · mic muted' : 'Live · mic on') + (sharing ? ' · camera shared' : '');
  $('cam').hidden = !camOn && S.preview !== 'camera-on';
  $('cam').classList.toggle('sharing', sharing);
  $('camBadgeText').textContent = sharing ? 'Sharing with AI' : camOn ? 'Preview only — not shared yet' : 'Preview';
  $('camPlaceholder').hidden = camOn;
  $('camVideo').hidden = !camOn;
}

// ---------- preview states (no live session) ----------
function setPreview(name) {
  if (busy()) return;
  S.preview = name;
  document.querySelectorAll('.pv').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.preview === name)));
  showNotice('');
  $('bubble').hidden = true;
  const map = { setup: 'setup', listening: 'listening', thinking: 'thinking', speaking: 'speaking', hand: 'hand', 'camera-on': 'setup', 'camera-denied': 'setup', ended: 'ended' };
  setPhase(map[name] || 'setup');
  if (name === 'speaking') { $('bubble').textContent = S.mode === 'lecturer' ? 'Could you give an example of that last claim?' : 'Hello! What would you recommend tonight?'; $('bubble').hidden = false; }
  if (name === 'camera-denied') showNotice('Camera permission was denied. Voice practice still works — allow the camera in your browser’s site settings to share slides or objects.', true);
  if (name === 'ended') showNotice('Practice ended. Microphone and camera released.');
  renderControls();
}

// ---------- website loader ----------
function setSiteStatus(msg, kind = '') {
  const el = $('siteStatus');
  if (!msg) { el.hidden = true; return; }
  el.textContent = msg; el.className = 'site-status ' + kind; el.hidden = false;
}

function renderSite() {
  const kind = S.mode;
  const site = S.sites[kind];
  const box = $('siteSummary');
  if (!MODES[kind].site || !site) { box.hidden = true; return; }
  $('siteTitle').textContent = site.title;
  const c = site.counts;
  $('siteCounts').textContent = kind === 'hotel'
    ? `Found ${c.rooms} room/feature lines, ${c.policies} policy lines, ${c.hours} hours lines, ${c.prices} prices.`
    : `Found ${c.prices} priced lines, ${c.hours} opening-hours lines, ${c.policies} service/dietary lines.`;
  const fill = (id, items, mk) => { const ul = $(id); ul.replaceChildren(...items.map(mk)); };
  fill('siteHighlights', site.highlights, (t) => Object.assign(document.createElement('li'), { textContent: t }));
  fill('siteWarnings', site.warnings, (t) => Object.assign(document.createElement('li'), { textContent: t }));
  fill('sitePages', site.pages, (p) => {
    const li = document.createElement('li');
    const a = document.createElement('a');
    a.textContent = p.title ? `${p.title} — ${p.url}` : p.url;
    if (/^https?:\/\//i.test(p.url)) { a.href = p.url; a.target = '_blank'; a.rel = 'noopener noreferrer'; }
    li.append(a); return li;
  });
  box.hidden = false;
}

async function loadSite() {
  const kind = S.mode;
  if (!MODES[kind].site || S.siteLoading) return;
  const url = $('siteUrl').value.trim();
  if (!url) { setSiteStatus('Paste the website address first.', 'err'); $('siteUrl').focus(); return; }
  S.siteLoading = true; S.sites[kind] = null; renderSite();
  $('loadSiteBtn').classList.add('loading'); $('loadSiteBtn').disabled = true; $('loadSiteLabel').textContent = 'Loading…';
  setSiteStatus('Loading the website and its relevant pages…');
  logEvent('site_loading', { kind });
  try {
    const r = await fetch('/api/site/load', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url, kind }), signal: AbortSignal.timeout(40000) });
    const j = await r.json().catch(() => ({}));
    if (!j.ok) throw Object.assign(new Error(j.error?.message || 'Could not load that website.'), { code: j.error?.code });
    S.sites[kind] = { ...j, url };
    if (S.mode === kind) { renderSite(); setSiteStatus(`Loaded ${j.pages.length} page${j.pages.length === 1 ? '' : 's'}. Check the summary below, then start practice.`, 'ok'); }
    logEvent('site_loaded', { kind, pages: j.pages.length, counts: j.counts });
  } catch (e) {
    const msg = e.name === 'TimeoutError' ? 'Loading took too long.' : e.message || 'Could not load that website.';
    if (S.mode === kind) { setSiteStatus(`${msg} You can paste the details below instead.`, 'err'); $('pasteWrap').open = true; }
    logEvent('site_failed', { kind, code: e.code || e.name, message: msg });
  } finally {
    S.siteLoading = false;
    $('loadSiteBtn').classList.remove('loading'); $('loadSiteBtn').disabled = false; $('loadSiteLabel').textContent = 'Load website';
  }
}

// keep each website mode's inputs when switching tabs
function saveSiteInputs(kind) { if (MODES[kind].site) S.siteInputs[kind] = { url: $('siteUrl').value, paste: $('sitePaste').value, open: $('pasteWrap').open }; }
function restoreSiteInputs(kind) {
  const v = S.siteInputs[kind] || { url: '', paste: '', open: false };
  $('siteUrl').value = v.url; $('sitePaste').value = v.paste; $('pasteWrap').open = v.open;
  if (MODES[kind].site) {
    const s = S.sites[kind];
    if (s) setSiteStatus(`Loaded ${s.pages.length} page${s.pages.length === 1 ? '' : 's'}.`, 'ok'); else setSiteStatus('');
    renderSite();
  }
}

// ---------- start-up validation / payload ----------
const val = (id) => $(id).value.trim();
function collectFields() {
  if (S.mode === 'interview') return { role: val('fInterviewRole') };
  if (S.mode === 'sales') return { product: val('fProduct'), buyer: val('fBuyer') };
  if (S.mode === 'custom') return { situation: val('fSituation'), myRole: val('fMyRole'), aiRole: val('fAiRole'), practising: val('fPractising') };
  return {};
}
function validateSetup() {
  const f = collectFields();
  if (S.mode === 'interview' && !f.role) return ['fInterviewRole', 'Enter the role you are interviewing for.'];
  if (S.mode === 'sales' && !f.product) return ['fProduct', 'Enter the product or service you are pitching.'];
  if (S.mode === 'sales' && !f.buyer) return ['fBuyer', 'Describe the type of buyer the AI should play.'];
  if (S.mode === 'custom' && !f.situation) return ['fSituation', 'Describe the situation.'];
  if (S.mode === 'custom' && !f.aiRole) return ['fAiRole', 'Tell the AI which role to play.'];
  if (MODES[S.mode].site && val('siteUrl') && !S.sites[S.mode] && !val('sitePaste')) return ['loadSiteBtn', 'Press “Load website” first, or clear the address to practise with a general guest.'];
  return null;
}
function collectSite() {
  if (!MODES[S.mode].site) return undefined;
  const s = S.sites[S.mode];
  const pasted = val('sitePaste');
  if (!s && !pasted) return undefined;
  return { title: s?.title || '', url: s?.url || '', source: s?.source, pasted };
}

// ---------- audio level / speech tracking ----------
// Gemini only closes a user turn promptly when the audio stream pauses. The app streams only while the user
// speaks and, after ~1.2 s of silence, signals the end: audioStreamEnd (conversation modes) or activityEnd
// (lecturer: ending an activity makes Gemini transcribe without replying, so the student stays silent).
const pre = [];
function meter(rms, speaking) {
  const f = $('meterFill');
  if (f) { f.style.width = Math.min(100, Math.round(rms * 600)) + '%'; f.classList.toggle('hot', speaking); }
}
function onMicBlock(pcm, rms) {
  const now = performance.now();
  if (!S.live || S.ending) return;
  if (S.muted) return;
  const lecturer = S.mode === 'lecturer';
  const headphones = $('headphones').checked && !lecturer;
  if (S.aiBusy && !headphones) { // half-duplex: don't listen while the AI talks, so speaker echo can't cut it off
    if (S.streaming && S.ws?.readyState === 1) { S.streaming = false; S.ws.send(JSON.stringify({ type: lecturer ? 'activityEnd' : 'audioEnd' })); }
    pre.length = 0; meter(0, false); return;
  }
  // adaptive threshold: track the quiet-room noise floor; speech must clearly exceed it
  if (S.floor === undefined || rms < S.floor * 1.5) S.floor = S.floor === undefined ? rms : S.floor * 0.95 + rms * 0.05;
  const speaking = rms > Math.max(cfg.speechRms, S.floor * 3);
  meter(rms, speaking);
  if (speaking) { S.lastSpeechAt = now; S.speechMs += 100; }
  const ws = S.ws;
  if (!ws || ws.readyState !== 1 || !S.readyForAudio) return;
  const send = (buf) => ws.send(JSON.stringify({ type: 'audio', data: b64FromBuffer(buf) }));
  if (speaking || (S.streaming && now - S.lastSpeechAt < 1200)) {
    if (!S.streaming) {
      S.streaming = true;
      if (lecturer) ws.send(JSON.stringify({ type: 'activityStart' }));
      pre.splice(0).forEach(send);
    }
    send(pcm);
  } else {
    if (S.streaming) {
      S.streaming = false;
      ws.send(JSON.stringify({ type: lecturer ? 'activityEnd' : 'audioEnd' }));
      logEvent(lecturer ? 'activity_end' : 'audio_stream_end');
    }
    pre.push(pcm); if (pre.length > 3) pre.shift();
  }
}
const silenceMs = () => performance.now() - S.lastSpeechAt;
const userSpeakingNow = () => !S.muted && silenceMs() < 300;

// ---------- transcript + typed messages ----------
let cur = { role: null, el: null };
function addLog(role, text, append = true) {
  const log = $('log');
  if (!(append && cur.role === role && cur.el)) {
    const li = document.createElement('li'); li.className = role === 'AI' ? '' : 'me';
    const b = document.createElement('b'); b.textContent = role;
    const sp = document.createElement('span'); li.append(b, sp); log.append(li); cur = { role, el: sp };
  }
  cur.el.textContent += text; log.hidden = false; log.scrollTop = log.scrollHeight;
}

// ---------- AI turn handling ----------
const newTranscript = () => S.transcript.filter((x) => x.t > S.lastQuestionAt && x.t > performance.now() - 150000).map((x) => x.text);

function onServer(m) {
  switch (m.type) {
    case 'ready':
      S.connecting = false; S.live = true; S.readyForAudio = true;
      S.lastSpeechAt = performance.now() - 100000; S.speechMs = 0;
      logEvent('session_ready');
      renderMode(); renderControls();
      setPhase('listening');
      if (S.mode === 'lecturer') { S.lec.stage = 'wait_speech'; logEvent('waiting_for_explanation'); setPhase('listening'); }
      else setPhase('thinking', 'Starting the conversation…');
      startFrames();
      break;
    case 'inputText':
      S.transcript.push({ t: performance.now(), text: m.text });
      addLog('You', m.text);
      break;
    case 'outputText':
      if (S.discard) break;
      S.bubble += m.text; $('bubble').textContent = S.bubble; $('bubble').hidden = false;
      addLog('AI', m.text);
      break;
    case 'audio':
      if (S.discard) break;
      if (!S.aiBusy) aiAudioStarted();
      S.player.enqueue(m.data);
      break;
    case 'interrupted':
      S.player.flush(); S.aiBusy = false; S.aiTurnDone = false; logEvent('interrupted');
      if (S.live && !S.ending) setPhase('listening');
      break;
    case 'turnComplete':
      if (S.discard) { S.discard = false; logEvent('discarded_turn_complete'); break; }
      S.aiTurnDone = true; maybeFinishAiTurn();
      break;
    case 'notice': showNotice(m.message); break;
    case 'error':
      logEvent('server_error', { message: m.message });
      finishEnd('error', m.message);
      break;
    case 'closed':
      if (busy()) finishEnd('error', m.message || 'The live session closed.');
      break;
    default: break;
  }
}

function aiAudioStarted() {
  S.aiBusy = true; S.aiTurnDone = false; S.bubble = ''; $('bubble').hidden = true;
  S.lastSpeechAt = performance.now() - 100000; S.speechMs = 0;
  if (S.player.state !== 'running') {
    S.player.resume();
    showNotice('The browser is blocking audio. Click anywhere on this page once, and make sure the tab is not muted.', true);
    const fix = () => { S.player?.resume(); showNotice(''); window.removeEventListener('pointerdown', fix); };
    window.addEventListener('pointerdown', fix);
  }
  if (S.mode === 'lecturer' && S.lec.stage === 'asking') {
    logEvent('question_audio_start'); logEvent('hand_lower', { reason: 'question_started' });
    S.lec.audioStarted = true;
  }
  setPhase('speaking');
}

function maybeFinishAiTurn() {
  if (!S.aiBusy || !S.aiTurnDone || S.player.busy) return;
  S.aiBusy = false; S.aiTurnDone = false;
  if (S.ending) { logEvent('feedback_done'); finishEnd('user'); return; }
  if (!S.live) return;
  if (S.mode === 'lecturer' && S.lec.stage === 'asking') {
    logEvent('question_end');
    Object.assign(S.lec, { stage: 'answering', answered: false, answerStartedAt: performance.now() });
    S.lastSpeechAt = performance.now() - 100000;
  }
  setPhase('listening');
}

// ---------- lecturer controller (timer + hand raise live in the app, not the model) ----------
function raiseHand() {
  Object.assign(S.lec, { stage: 'hand', handAt: performance.now(), pauseAt: 0 });
  logEvent('hand_raise');
  setPhase('hand');
}

function lectureTick() {
  const L = S.lec;
  const now = performance.now();
  if (S.ending) return;
  if (S.muted || S.aiBusy) { if (L.stage === 'timer') L.dueAt += 100; return; } // timer pauses while muted or the AI talks
  switch (L.stage) {
    case 'wait_speech': // the 20 s timer starts when the lecturer begins explaining
      if (userSpeakingNow()) {
        L.stage = 'timer'; L.dueAt = now + cfg.timerS * 1000; S.speechMs = 0;
        logEvent('timer_started', { seconds: cfg.timerS });
        setPhase('listening');
      }
      break;
    case 'timer':
      if (now >= L.dueAt) {
        logEvent('timer_elapsed');
        if (S.speechMs >= cfg.minSpeechMs) raiseHand();
        else { L.stage = 'wait_enough'; logEvent('keep_listening', { speechMs: S.speechMs }); }
      }
      break;
    case 'wait_enough': // not enough said for a meaningful question yet: keep listening
      if (S.speechMs >= cfg.minSpeechMs) raiseHand();
      break;
    case 'hand': { // hand is up; ask at the next natural pause, one question at a time
      const sil = silenceMs();
      if (sil < 300) { L.pauseAt = 0; break; }
      if (sil >= cfg.pauseMs && now - L.handAt >= cfg.handDwellMs && !S.discard) {
        if (!L.pauseAt) { L.pauseAt = now; logEvent('pause_detected', { silenceMs: Math.round(sil) }); }
        if (newTranscript().length || now - L.pauseAt >= cfg.transcriptWaitMs) {
          const tr = newTranscript();
          Object.assign(L, { stage: 'asking', audioStarted: false, resumeSince: 0, askedAt: now });
          S.lastQuestionAt = performance.now();
          logEvent('question_requested', { transcriptChars: tr.join(' ').length });
          S.ws.send(JSON.stringify({ type: 'ask', transcript: tr }));
          setPhase('hand', 'Hand raised — the student is forming a question');
          S.player.resume();
        }
      }
      break;
    }
    case 'asking':
      if (!L.audioStarted) {
        if (userSpeakingNow()) { // user resumed before the question played → drop it, hand stays up, wait for another pause
          L.resumeSince ||= now;
          if (now - L.resumeSince > 400) {
            logEvent('question_cancelled', { reason: 'user_resumed' });
            S.discard = true; L.stage = 'hand'; L.handAt = now - cfg.handDwellMs; L.pauseAt = 0;
            S.lastQuestionAt = 0;
            setPhase('hand');
          }
        } else L.resumeSince = 0;
        if (L.stage === 'asking' && now - L.askedAt > cfg.askTimeoutMs) {
          logEvent('question_timeout'); S.discard = true; L.stage = 'hand'; L.handAt = now - cfg.handDwellMs; L.pauseAt = 0; setPhase('hand');
        }
      }
      break;
    case 'answering': // listen to the full answer before the next timer can start
      if (userSpeakingNow()) { if (!L.answered) logEvent('answer_started'); L.answered = true; }
      if (L.answered && silenceMs() >= cfg.answerPauseMs) { logEvent('answer_finished'); L.stage = 'wait_speech'; S.speechMs = 0; setPhase('listening'); }
      else if (!L.answered && now - L.answerStartedAt > cfg.answerTimeoutMs) { logEvent('answer_timeout'); L.stage = 'wait_speech'; S.speechMs = 0; setPhase('listening'); }
      break;
    default: break;
  }
}

// conversation modes: a simple "thinking" cue between the user finishing and the AI replying
function conversationTick() {
  if (S.aiBusy || S.muted || S.ending) return;
  if (S.phase === 'listening' && S.speechMs > 400 && silenceMs() > 700 && silenceMs() < 6000) { S.speechMs = 0; setPhase('thinking'); }
  else if (S.phase === 'thinking' && userSpeakingNow()) setPhase('listening');
}

// ---------- camera ----------
async function toggleCamera() {
  if (S.camStream) { stopCamera(); showNotice(''); renderControls(); return; }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' }, audio: false });
    S.camStream = stream;
    $('camVideo').srcObject = stream;
    showNotice('');
    if (S.live) startFrames();
    logEvent('camera_on');
  } catch (e) {
    logEvent('camera_denied', { error: e.name });
    showNotice(
      e.name === 'NotAllowedError' || e.name === 'SecurityError'
        ? 'Camera permission was denied. Voice practice still works — allow the camera in your browser’s site settings to show slides or objects.'
        : e.name === 'NotFoundError' ? 'No camera was found. Voice practice still works.'
        : e.name === 'NotReadableError' ? 'The camera is in use by another app. Close it and try again; voice practice still works.'
        : 'No camera could be started (' + (e.name || 'error') + '). Voice practice still works.',
      true,
    );
  }
  renderControls();
}

function stopCamera() {
  if (S.camTimer) { clearInterval(S.camTimer); S.camTimer = null; }
  if (S.camStream) { S.camStream.getTracks().forEach((t) => t.stop()); S.camStream = null; }
  $('camVideo').srcObject = null;
  logEvent('camera_off');
}

const frameCanvas = document.createElement('canvas');
function startFrames() {
  if (S.camTimer || !S.camStream || !S.live || S.ending) return;
  S.camTimer = setInterval(() => {
    const v = $('camVideo');
    if (!S.live || S.ending || !S.camStream || v.readyState < 2 || !v.videoWidth || S.ws?.readyState !== 1) return;
    const w = Math.min(512, v.videoWidth);
    frameCanvas.width = w; frameCanvas.height = Math.round((w * v.videoHeight) / v.videoWidth);
    frameCanvas.getContext('2d').drawImage(v, 0, 0, frameCanvas.width, frameCanvas.height);
    S.ws.send(JSON.stringify({ type: 'video', data: frameCanvas.toDataURL('image/jpeg', 0.6).split(',')[1] }));
    S.framesSent = (S.framesSent || 0) + 1;
  }, 1000); // Gemini Live accepts at most ~1 frame per second
}

// ---------- session lifecycle ----------
async function startSession() {
  if (busy()) return;
  S.preview = null;
  document.querySelectorAll('.pv').forEach((b) => b.setAttribute('aria-pressed', 'false'));
  showNotice('');
  const bad = validateSetup();
  const err = $('formError');
  if (bad) { err.textContent = bad[1]; err.hidden = false; $(bad[0]).focus(); return; }
  err.hidden = true;
  if (!S.cfg.hasKey && !S.cfg.mock) {
    setPhase('error', 'Gemini API key missing');
    showNotice('No GEMINI_API_KEY found on the server. Add it to the .env file and restart the app (see README).', true);
    return;
  }
  Object.assign(S, { connecting: true, muted: false, transcript: [], lastQuestionAt: 0, bubble: '', discard: false, aiBusy: false, aiTurnDone: false, readyForAudio: false, framesSent: 0, streaming: false, floor: undefined, ending: false });
  S.lec = { stage: 'idle', dueAt: 0, handAt: 0, pauseAt: 0, audioStarted: false, askedAt: 0, answered: false, answerStartedAt: 0, resumeSince: 0 };
  pre.length = 0;
  $('log').replaceChildren(); $('log').hidden = true; cur = { role: null, el: null };
  $('bubble').hidden = true;
  const payload = { type: 'start', mode: S.mode, language: S.lang, fields: collectFields(), extra: val('fExtra'), site: collectSite() };
  renderMode(); renderControls(); setPhase('connecting', 'Waiting for microphone permission…');

  try {
    S.player = createPlayer(() => maybeFinishAiTurn()); // created inside the click so the browser allows audio
    await S.player.resume();
    S.mic = await startMic(onMicBlock);
  } catch (e) {
    logEvent('mic_failed', { error: e.name });
    cleanupDevices();
    Object.assign(S, { connecting: false });
    renderMode(); renderControls();
    setPhase('error', 'Microphone unavailable');
    showNotice(
      e.name === 'NotAllowedError' ? 'Microphone permission is required to practise. Click the lock or camera icon in the address bar, allow the microphone, then press Start practice again.'
      : e.name === 'NotFoundError' ? 'No microphone was found. Plug one in or check your system sound settings, then try again.'
      : e.name === 'NotReadableError' ? 'The microphone is in use by another app. Close it and try again.'
      : 'Could not start the microphone (' + (e.name || 'error') + ').', true);
    return;
  }
  logEvent('mic_on');
  setPhase('connecting');

  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/live`);
  S.ws = ws;
  const connectTimer = setTimeout(() => { if (S.connecting && S.ws === ws) finishEnd('error', 'Connecting to Gemini took too long. Check your internet connection and API key, then try again.'); }, 20000);
  ws.onopen = () => ws.send(JSON.stringify(payload));
  ws.onmessage = (e) => { try { const m = JSON.parse(e.data); if (m.type === 'ready') clearTimeout(connectTimer); onServer(m); } catch (err2) { console.error(err2); } };
  ws.onerror = () => { if (S.connecting && S.ws === ws) finishEnd('error', 'Could not reach the Practice Room server. Is it still running?'); };
  ws.onclose = () => { if (S.ws === ws && busy()) finishEnd('error', 'The connection to the server was lost. Press Start practice to reconnect.'); };

  S.tick = setInterval(() => { if (!S.live) return; S.mode === 'lecturer' ? lectureTick() : conversationTick(); }, 100);
}

function releaseInputs() {
  if (S.tick) { clearInterval(S.tick); S.tick = null; }
  if (S.mic) { S.mic.stop(); S.mic = null; logEvent('mic_released'); }
  stopCamera();
}
function cleanupDevices() {
  releaseInputs();
  if (S.player) { S.player.close(); S.player = null; }
}

// End practice: devices are released immediately; the AI then gives brief spoken feedback before the session closes.
function endPractice() {
  if (S.ending) { finishEnd('user'); return; } // second click = skip feedback
  if (!S.live) { finishEnd('user'); return; }
  if (S.streaming && S.ws?.readyState === 1) { S.ws.send(JSON.stringify({ type: S.mode === 'lecturer' ? 'activityEnd' : 'audioEnd' })); S.streaming = false; }
  S.ending = true;
  logEvent('session_ending');
  releaseInputs();
  S.player?.flush(); S.aiBusy = false; S.aiTurnDone = false; S.discard = false;
  if (S.ws?.readyState === 1) {
    S.ws.send(JSON.stringify({ type: 'feedback' }));
    logEvent('feedback_requested');
    S.endTimer = setTimeout(() => { logEvent('feedback_timeout'); finishEnd('user'); }, 30000);
    setPhase('thinking');
    renderControls();
  } else finishEnd('user');
}

function finishEnd(reason = 'user', message) {
  if (!busy() && !S.ws) return;
  clearTimeout(S.endTimer); S.endTimer = null;
  logEvent('session_end', { reason });
  const ws = S.ws; S.ws = null;
  S.live = false; S.connecting = false; S.ending = false; S.readyForAudio = false;
  try { if (ws && ws.readyState <= 1) { ws.send(JSON.stringify({ type: 'end' })); ws.close(); } } catch { /* ignore */ }
  cleanupDevices();
  S.lec.stage = 'idle'; S.muted = false; S.aiBusy = false; S.discard = false;
  renderMode();
  if (reason === 'error') {
    setPhase('error', 'Session stopped');
    showNotice(message || 'The live session stopped unexpectedly. Press Start practice to try again.', true);
  } else {
    setPhase('ended');
    showNotice('Practice ended. Microphone, camera and live session are closed.');
  }
  $('bubble').hidden = true;
  renderControls();
}

function toggleMute() {
  if (!S.live || S.ending) return;
  S.muted = !S.muted;
  S.mic?.setMuted(S.muted);
  if (S.muted && S.streaming && S.ws?.readyState === 1) { S.streaming = false; S.ws.send(JSON.stringify({ type: S.mode === 'lecturer' ? 'activityEnd' : 'audioEnd' })); }
  if (!S.muted) S.lastSpeechAt = performance.now() - 100000;
  logEvent(S.muted ? 'mic_muted' : 'mic_unmuted');
  if (['listening', 'thinking'].includes(S.phase)) setPhase('listening');
  renderControls();
}

// ---------- wiring ----------
function switchMode(mode) {
  if (busy() || mode === S.mode) return;
  saveSiteInputs(S.mode);
  S.mode = mode; showNotice('');
  restoreSiteInputs(mode);
  renderMode();
  if (S.preview) setPreview(S.preview); else renderControls();
  logEvent('mode:' + mode);
}
document.querySelectorAll('.tab').forEach((t) => t.addEventListener('click', () => switchMode(t.dataset.mode)));
$('g-site').addEventListener('input', (e) => {
  if (e.target.id === 'siteUrl' && S.sites[S.mode] && S.sites[S.mode].url !== $('siteUrl').value.trim()) { S.sites[S.mode] = null; renderSite(); setSiteStatus('Address changed — load the website again.'); }
});
$('siteUrl').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); loadSite(); } });
$('loadSiteBtn').addEventListener('click', loadSite);
document.querySelectorAll('.seg-btn').forEach((b) => b.addEventListener('click', () => {
  if (busy()) return;
  S.lang = b.dataset.lang; renderLang(); logEvent('lang:' + S.lang);
}));
document.querySelectorAll('.pv').forEach((b) => b.addEventListener('click', () => setPreview(b.dataset.preview)));
$('startBtn').addEventListener('click', startSession);
$('endBtn').addEventListener('click', endPractice);
$('muteBtn').addEventListener('click', toggleMute);
$('camBtnSetup').addEventListener('click', toggleCamera);
$('camBtnLive').addEventListener('click', toggleCamera);
$('sayForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('sayInput').value.trim();
  if (!text || !S.live || S.ending || S.ws?.readyState !== 1) return;
  S.ws.send(JSON.stringify({ type: 'say', text }));
  addLog('You (typed)', text, false);
  logEvent('typed_message', { chars: text.length });
  $('sayInput').value = '';
  if (S.mode !== 'lecturer') setPhase('thinking');
});
window.addEventListener('pagehide', () => { if (busy()) finishEnd('user'); });

// debug / test hooks
window.__practice = {
  events, cfg,
  state: () => ({
    phase: S.phase, mode: S.mode, lang: S.lang, live: S.live, ending: S.ending, muted: S.muted, lecStage: S.lec.stage,
    wsState: S.ws ? S.ws.readyState : null, camOn: Boolean(S.camStream), micOn: Boolean(S.mic), framesSent: S.framesSent || 0,
    micTracks: S.mic ? S.mic.stream.getTracks().map((t) => t.readyState) : [],
    camTracks: S.camStream ? S.camStream.getTracks().map((t) => t.readyState) : [],
    siteLoaded: Boolean(S.sites[S.mode]),
  }),
};

// boot
(async () => {
  $('char').innerHTML = '<img id="mascotImg" class="mascot" alt="" width="240" height="240" decoding="async">';
  try { S.cfg = await (await fetch('/api/config')).json(); } catch { /* offline */ }
  renderLang(); renderMode(); renderControls();
  setPhase('setup');
})();
