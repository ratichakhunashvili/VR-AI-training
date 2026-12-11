// Simulated Gemini session used when no API key is present and --mock / MOCK_GEMINI=1 is set.
// Speaks the same browser<->server protocol as the real proxy, so the whole event flow can be tested.
import { buildAskMessage, buildFeedbackMessage, buildSystemInstruction } from './prompts.js';
import { resolveVoice } from './gemini.js';

export const mockDebug = { lastMode: null, lastLanguage: null, lastSystemInstruction: '', lastVoice: null };

const LECTURE_LINES = [
  'Today we cover photosynthesis and the role of chlorophyll in capturing light.',
  'The Calvin cycle fixes carbon dioxide into glucose, and that is the key claim here.',
  'For example, a leaf in full sun produces more oxygen than one in shade.',
  'Remember that the light reactions happen in the thylakoid membranes.',
];
const WAITER_REPLIES = [
  'Hello! Could I see the menu, and what do you recommend tonight?',
  'I will take the grilled trout, please. And could we have some water?',
];

function tone(seconds, freq = 330) {
  const rate = 24000;
  const n = Math.floor(seconds * rate);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const env = Math.min(1, i / 800, (n - i) / 800);
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * 6000 * env), i * 2);
  }
  return buf;
}

export function attachMockSession({ start, send, log }) {
  mockDebug.lastMode = start.mode; mockDebug.lastLanguage = start.language; mockDebug.lastVoice = resolveVoice(start.mode, start.voice);
  mockDebug.lastSystemInstruction = buildSystemInstruction(start);
  let ready = false;
  let ended = false;
  let audioMs = 0;
  let lineIdx = 0;
  let replyIdx = 0;
  let speakingUntil = 0;
  const lecture = start.mode === 'lecturer';
  const timers = new Set();
  let lastTranscript = '';
  const notes = [];
  // tiny stand-in for Gemini's turn detection in non-lecture modes
  let loudMs = 0;
  let quietMs = 0;
  let heardSpeech = false;

  const later = (ms, fn) => { const t = setTimeout(() => { timers.delete(t); if (!ended) fn(); }, ms); timers.add(t); };

  const speak = (text, seconds = 2) => {
    send({ type: 'outputText', text });
    const chunk = tone(0.5);
    const chunks = Math.ceil(seconds / 0.5);
    for (let i = 0; i < chunks; i++) later(i * 150, () => send({ type: 'audio', data: chunk.toString('base64') }));
    later(chunks * 150 + 50, () => send({ type: 'turnComplete' }));
  };

  later(150, () => {
    ready = true; log?.('mock session ready'); send({ type: 'ready' });
    if (!lecture) { speakingUntil = Date.now() + 1800; later(300, () => speak('Hello! (mock opening line)', 1)); }
  });

  return {
    handle(m) {
      if (!ready) return;
      if (m.type === 'audio') {
        const pcm = Buffer.from(m.data, 'base64');
        let sum = 0;
        const n = pcm.length / 2;
        for (let i = 0; i < n; i++) { const v = pcm.readInt16LE(i * 2) / 32768; sum += v * v; }
        const rms = Math.sqrt(sum / Math.max(1, n));
        const ms = (n / 16000) * 1000;
        audioMs += ms;
        if (lecture) {
          if (audioMs >= 2500) {
            audioMs = 0;
            lastTranscript = LECTURE_LINES[lineIdx++ % LECTURE_LINES.length];
            send({ type: 'inputText', text: lastTranscript + ' ' });
          }
        } else if (Date.now() > speakingUntil) {
          if (rms > 0.02) { loudMs += ms; quietMs = 0; if (loudMs > 600) heardSpeech = true; }
          else { quietMs += ms; if (heardSpeech && quietMs > 700) {
            heardSpeech = false; loudMs = 0; quietMs = 0;
            send({ type: 'inputText', text: 'Good evening, welcome. ' });
            speakingUntil = Date.now() + 2500;
            speak(WAITER_REPLIES[replyIdx++ % WAITER_REPLIES.length], 1.5);
          } }
        }
      } else if (m.type === 'feedback') {
        log?.('mock got FEEDBACK prompt:\n' + buildFeedbackMessage({ language: start.language, mode: start.mode }));
        later(300, () => speak('You did well explaining clearly. One improvement: add a concrete example. (mock feedback)', 1.5));
      } else if (m.type === 'say') {
        if (lecture) notes.push(m.text);
        else later(300, () => speak('Noted: ' + String(m.text).slice(0, 60), 1));
      } else if (m.type === 'ask') {
        const prompt = buildAskMessage({ transcript: m.transcript, language: start.language, notes });
        log?.('mock got ASK prompt:\n' + prompt);
        const recent = (m.transcript || []).join(' ').trim();
        const topic = recent.split(/[.,]/).filter(Boolean).pop()?.trim() || 'that last point';
        later(1200, () => speak(`Sorry, could you explain what you meant by "${topic.slice(0, 60)}"?`, 2));
      }
    },
    close() { ended = true; timers.forEach(clearTimeout); timers.clear(); },
  };
}
