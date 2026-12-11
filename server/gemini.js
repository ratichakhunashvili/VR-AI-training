// Proxies one browser session to Gemini Live over WebSocket.
// The API key stays on the server (query param on the upstream URL only).
import WebSocket from 'ws';
import { buildSystemInstruction, buildAskMessage, buildOpening, buildFeedbackMessage, langOf } from './prompts.js';

const ENDPOINT =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';

// Male Gemini Live voices offered for the VR robot (the face is a man's). The first is the default.
export const ASSISTANT_VOICES = ['Orus', 'Charon', 'Fenrir', 'Algenib', 'Alnilam', 'Iapetus', 'Schedar', 'Puck'];
export function resolveVoice(mode, requested) {
  if (mode === 'assistant') {
    if (ASSISTANT_VOICES.includes(requested)) return requested;
    const env = (process.env.GEMINI_VR_VOICE || '').trim();
    return ASSISTANT_VOICES.includes(env) ? env : ASSISTANT_VOICES[0];
  }
  return (process.env.GEMINI_VOICE || '').trim() || undefined;
}

export function buildSetup({ model, mode, language, fields, extra, site, voice }) {
  const lecturer = mode === 'lecturer';
  const generationConfig = { responseModalities: ['AUDIO'] };
  const speech = {};
  const code = process.env.GEMINI_SPEECH_LANGUAGE_CODE || (langOf(language) === 'ka' ? 'ka-GE' : '');
  if (code) speech.languageCode = code; // accepted by gemini-3.8-live and gemini-4-live (checked with a live key)
  const voiceName = resolveVoice(mode, voice);
  if (voiceName) speech.voiceConfig = { prebuiltVoiceConfig: { voiceName } };
  if (Object.keys(speech).length) generationConfig.speechConfig = speech;
  const setup = {
    model: model.startsWith('models/') ? model : `models/${model}`,
    generationConfig,
    systemInstruction: { parts: [{ text: buildSystemInstruction({ mode, language: langOf(language), fields, extra, site }) }] },
    inputAudioTranscription: {},
    outputAudioTranscription: {},
    // long sessions: keep the most recent context instead of failing when the window fills
    contextWindowCompression: { slidingWindow: {} },
  };
  if (lecturer) {
    // The app decides when the student speaks: Gemini's own turn detection is off and the app
    // brackets each stretch of speech with activityStart/activityEnd.
    setup.realtimeInputConfig = { automaticActivityDetection: { disabled: true } };
  } else {
    setup.realtimeInputConfig = {
      automaticActivityDetection: { endOfSpeechSensitivity: 'END_SENSITIVITY_LOW', silenceDurationMs: 700 },
    };
  }
  return { setup };
}

export function friendlyClose(code, reason) {
  const r = String(reason || '');
  if (/quota|exhausted|rate/i.test(r)) return 'Gemini says the usage limit was reached. Wait a minute and try again, or check your plan and quota.';
  if (/api key|permission|denied|unauth/i.test(r) || code === 1008) return `Gemini rejected the request${r ? ': ' + r.slice(0, 160) : ''}. Check GEMINI_API_KEY and that the key can use the Live API and the chosen model.`;
  if (/model|not found|not supported/i.test(r)) return `The model may be unavailable: ${r.slice(0, 160)}. Try another GEMINI_MODEL in .env.`;
  return `The live session closed${r ? ': ' + r.slice(0, 160) : '.'} Press Start practice to reconnect.`;
}

export function attachGeminiSession({ start, model, apiKey, send }) {
  const upstream = new WebSocket(`${ENDPOINT}?key=${encodeURIComponent(apiKey)}`);
  let ready = false;
  let closed = false;
  const lecturer = start.mode === 'lecturer';
  const notes = []; // typed instructions, applied to lecturer questions

  const up = (obj) => { if (upstream.readyState === WebSocket.OPEN) upstream.send(JSON.stringify(obj)); };
  const userTurn = (text) => up({ clientContent: { turns: [{ role: 'user', parts: [{ text }] }], turnComplete: true } });

  upstream.on('open', () => up(buildSetup({ model, ...start })));

  upstream.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.setupComplete) {
      ready = true;
      send({ type: 'ready' });
      const opening = buildOpening({ mode: start.mode, language: start.language });
      if (opening) userTurn(opening); // the AI opens, so you hear it speak right away
      return;
    }
    const sc = msg.serverContent;
    if (sc) {
      for (const part of sc.modelTurn?.parts || []) {
        if (part.inlineData?.data) send({ type: 'audio', data: part.inlineData.data });
      }
      if (sc.inputTranscription?.text) send({ type: 'inputText', text: sc.inputTranscription.text });
      if (sc.outputTranscription?.text) send({ type: 'outputText', text: sc.outputTranscription.text });
      if (sc.interrupted) send({ type: 'interrupted' });
      if (sc.turnComplete) send({ type: 'turnComplete' });
    }
    if (msg.goAway) send({ type: 'notice', message: 'The live session will close soon; you may need to restart practice.' });
  });

  upstream.on('unexpected-response', (_req, res) => {
    send({ type: 'error', message: `Gemini rejected the connection (HTTP ${res.statusCode}). Check GEMINI_API_KEY and GEMINI_MODEL.` });
  });
  upstream.on('error', (e) => send({ type: 'error', message: `Could not reach Gemini: ${e.message}. Check your internet connection.` }));
  upstream.on('close', (code, reason) => {
    if (closed) return;
    closed = true;
    send({ type: 'closed', code, reason: String(reason || ''), message: friendlyClose(code, reason) });
  });

  return {
    handle(m) {
      if (!ready) return;
      switch (m.type) {
        case 'audio': up({ realtimeInput: { audio: { data: m.data, mimeType: 'audio/pcm;rate=16000' } } }); break;
        case 'audioEnd': if (!lecturer) up({ realtimeInput: { audioStreamEnd: true } }); break;
        case 'activityStart': if (lecturer) up({ realtimeInput: { activityStart: {} } }); break;
        case 'activityEnd': if (lecturer) up({ realtimeInput: { activityEnd: {} } }); break;
        case 'video': up({ realtimeInput: { video: { data: m.data, mimeType: 'image/jpeg' } } }); break;
        case 'say': {
          const text = String(m.text || '').trim().slice(0, 500);
          if (!text) break;
          if (lecturer) { notes.push(text); break; } // student stays silent; the note shapes the next question
          userTurn(`[Message typed by the user, not spoken. If it is an instruction, follow it from now on; otherwise reply to it in character, briefly, by voice.] ${text}`);
          break;
        }
        case 'ask': up({ clientContent: { turns: [{ role: 'user', parts: [{ text: buildAskMessage({ transcript: m.transcript, language: start.language, notes }) }] }], turnComplete: true } }); break;
        case 'feedback': userTurn(buildFeedbackMessage({ language: start.language, mode: start.mode })); break;
        default: break;
      }
    },
    close() {
      closed = true;
      try { upstream.close(); } catch { /* ignore */ }
      try { upstream.terminate(); } catch { /* ignore */ }
    },
  };
}
