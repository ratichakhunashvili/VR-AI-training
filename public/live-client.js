// Small conversation-mode voice session for the VR room (the practice page keeps its own, richer controller in app.js).
// Same protocol as app.js: mic → /live WebSocket → Gemini Live → audio back.
import { startMic, createPlayer, b64FromBuffer } from './audio.js';

const SPEECH_RMS = 0.012;      // minimum level; the real threshold adapts to room noise
const END_SILENCE_MS = 1200;   // after this much silence tell Gemini the user's turn is over (audioStreamEnd)

/**
 * callbacks: onPhase(phase, text), onText(role, text), onMeter(rms, speaking), onEnd(reason, message?)
 * phases: connecting | listening | thinking | speaking | ended | error
 */
export function createLiveSession({ mode = 'assistant', language = 'ka', extra = '', voice, fullDuplex = false, ...cb }) {
  const events = [];
  const log = (name, extra2 = {}) => events.push({ t: Math.round(performance.now()), name, ...extra2 });
  const S = { ws: null, mic: null, player: null, phase: 'idle', live: false, muted: false, aiBusy: false, aiTurnDone: false, streaming: false, floor: undefined, lastSpeechAt: 0, speechMs: 0, ready: false, ended: false };
  const pre = [];
  let thinkTimer = null;

  function setPhase(phase, text) {
    S.phase = phase; cb.onPhase?.(phase, text); log('phase:' + phase);
  }

  function onMicBlock(pcm, rms) {
    if (!S.live || S.muted || S.ended) return;
    const now = performance.now();
    if (S.aiBusy && !fullDuplex) { // half-duplex: ignore the mic while the AI talks so speaker echo can't cut it off
      if (S.streaming && S.ws?.readyState === 1) { S.streaming = false; S.ws.send(JSON.stringify({ type: 'audioEnd' })); }
      pre.length = 0; cb.onMeter?.(0, false); return;
    }
    if (S.floor === undefined || rms < S.floor * 1.5) S.floor = S.floor === undefined ? rms : S.floor * 0.95 + rms * 0.05;
    const speaking = rms > Math.max(SPEECH_RMS, S.floor * 3);
    cb.onMeter?.(rms, speaking);
    if (speaking) { S.lastSpeechAt = now; S.speechMs += 100; }
    const ws = S.ws;
    if (!ws || ws.readyState !== 1 || !S.ready) return;
    const send = (buf) => ws.send(JSON.stringify({ type: 'audio', data: b64FromBuffer(buf) }));
    if (speaking || (S.streaming && now - S.lastSpeechAt < END_SILENCE_MS)) {
      if (!S.streaming) { S.streaming = true; pre.splice(0).forEach(send); }
      send(pcm);
    } else {
      if (S.streaming) { S.streaming = false; ws.send(JSON.stringify({ type: 'audioEnd' })); log('audio_stream_end'); }
      pre.push(pcm); if (pre.length > 3) pre.shift();
    }
  }

  function maybeFinishAiTurn() {
    if (!S.aiBusy || !S.aiTurnDone || S.player.busy) return;
    S.aiBusy = false; S.aiTurnDone = false;
    S.lastSpeechAt = performance.now() - 100000;
    if (S.live) setPhase('listening');
  }

  function onServer(m) {
    switch (m.type) {
      case 'ready':
        S.live = true; S.ready = true; S.lastSpeechAt = performance.now() - 100000;
        log('session_ready'); setPhase('thinking', 'Starting…');
        break;
      case 'inputText': cb.onText?.('You', m.text); break;
      case 'outputText': cb.onText?.('AI', m.text); break;
      case 'audio':
        if (!S.aiBusy) {
          S.aiBusy = true; S.aiTurnDone = false; S.speechMs = 0; S.lastSpeechAt = performance.now() - 100000;
          if (S.player.state !== 'running') { S.player.resume(); cb.onAudioBlocked?.(); }
          setPhase('speaking');
        }
        S.player.enqueue(m.data);
        break;
      case 'interrupted': S.player.flush(); S.aiBusy = false; S.aiTurnDone = false; log('interrupted'); setPhase('listening'); break;
      case 'turnComplete': S.aiTurnDone = true; maybeFinishAiTurn(); break;
      case 'notice': cb.onNotice?.(m.message); break;
      case 'error': finish('error', m.message); break;
      case 'closed': if (!S.ended) finish('error', m.message || 'The live session closed.'); break;
      default: break;
    }
  }

  function finish(reason, message) {
    if (S.ended) return;
    S.ended = true; S.live = false; S.ready = false; clearInterval(thinkTimer);
    const ws = S.ws; S.ws = null;
    try { if (ws && ws.readyState <= 1) { ws.send(JSON.stringify({ type: 'end' })); ws.close(); } } catch { /* ignore */ }
    if (S.mic) { S.mic.stop(); S.mic = null; log('mic_released'); }
    if (S.player) { S.player.close(); S.player = null; }
    setPhase(reason === 'error' ? 'error' : 'ended', reason === 'error' ? message : undefined);
    cb.onEnd?.(reason, message);
  }

  return {
    events,
    get state() { return { phase: S.phase, live: S.live, muted: S.muted, micTracks: S.mic ? S.mic.stream.getTracks().map((t) => t.readyState) : [], wsState: S.ws ? S.ws.readyState : null }; },
    level: () => (S.player && S.aiBusy ? S.player.level() : 0),
    // must be called from a click/controller press so the browser lets us play audio and open the mic
    async start() {
      setPhase('connecting', 'Waiting for microphone permission…');
      try {
        S.player = createPlayer(() => maybeFinishAiTurn());
        await S.player.resume();
        S.mic = await startMic(onMicBlock);
      } catch (e) {
        if (S.player) { S.player.close(); S.player = null; }
        S.ended = true;
        const msg = e.name === 'NotAllowedError' ? 'Microphone permission is required. Allow the microphone for this site in the browser, then try again.'
          : e.name === 'NotFoundError' ? 'No microphone was found.'
          : e.name === 'NotReadableError' ? 'The microphone is in use by another app.'
          : 'Could not start the microphone (' + (e.name || 'error') + ').';
        setPhase('error', msg); cb.onEnd?.('error', msg);
        return false;
      }
      log('mic_on');
      setPhase('connecting', 'Connecting…');
      const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/live`);
      S.ws = ws;
      const connectTimer = setTimeout(() => { if (!S.live) finish('error', 'Connecting took too long. Check the internet connection and API key, then try again.'); }, 20000);
      ws.onopen = () => ws.send(JSON.stringify({ type: 'start', mode, language, fields: {}, extra, voice }));
      ws.onmessage = (e) => { try { const m = JSON.parse(e.data); if (m.type === 'ready') clearTimeout(connectTimer); onServer(m); } catch (err) { console.error(err); } };
      ws.onerror = () => { if (!S.live) finish('error', 'Could not reach the server. Is it still running?'); };
      ws.onclose = () => { if (S.ws === ws && !S.ended) finish('error', 'The connection to the server was lost.'); };
      // "thinking" cue between the user finishing and the AI replying
      thinkTimer = setInterval(() => {
        if (!S.live || S.aiBusy || S.muted) return;
        const sil = performance.now() - S.lastSpeechAt;
        if (S.phase === 'listening' && S.speechMs > 400 && sil > 700 && sil < 8000) { S.speechMs = 0; setPhase('thinking'); }
        else if (S.phase === 'thinking' && sil < 300) setPhase('listening');
      }, 100);
      return true;
    },
    mute(m) {
      if (!S.live) return;
      S.muted = m; S.mic?.setMuted(m);
      if (m && S.streaming && S.ws?.readyState === 1) { S.streaming = false; S.ws.send(JSON.stringify({ type: 'audioEnd' })); }
      if (!m) S.lastSpeechAt = performance.now() - 100000;
      log(m ? 'mic_muted' : 'mic_unmuted'); cb.onMuted?.(m);
    },
    say(text) {
      if (!S.live || S.ws?.readyState !== 1) return;
      S.ws.send(JSON.stringify({ type: 'say', text })); setPhase('thinking');
    },
    end() { finish('user'); },
  };
}
