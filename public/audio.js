// Microphone capture (16 kHz PCM) and AI audio playback (24 kHz PCM).

export function b64FromBuffer(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export async function startMic(onBlock) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  const ctx = new AudioContext();
  await ctx.audioWorklet.addModule('/pcm-worklet.js');
  const src = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, 'pcm-capture');
  node.port.onmessage = (e) => onBlock(e.data.pcm, e.data.rms);
  const sink = ctx.createGain();
  sink.gain.value = 0;
  src.connect(node); node.connect(sink); sink.connect(ctx.destination);
  if (ctx.state === 'suspended') await ctx.resume();
  return {
    stream,
    setMuted(m) { stream.getAudioTracks().forEach((t) => { t.enabled = !m; }); },
    stop() {
      stream.getTracks().forEach((t) => t.stop());
      try { node.port.onmessage = null; node.disconnect(); src.disconnect(); } catch { /* ignore */ }
      ctx.close().catch(() => {});
    },
  };
}

export function createPlayer(onIdle) {
  const ctx = new AudioContext({ sampleRate: 24000 });
  const analyser = ctx.createAnalyser(); // used for lip-sync (VR robot); harmless for the 2D app
  analyser.fftSize = 512;
  analyser.connect(ctx.destination);
  const td = new Uint8Array(analyser.fftSize);
  let nextT = 0;
  const sources = new Set();
  return {
    get busy() { return sources.size > 0; },
    get state() { return ctx.state; },
    level() { // 0..1 loudness of what is playing right now
      analyser.getByteTimeDomainData(td);
      let s = 0; for (let i = 0; i < td.length; i++) { const v = (td[i] - 128) / 128; s += v * v; }
      return Math.min(1, Math.sqrt(s / td.length) * 4);
    },
    resume() { return ctx.state === 'suspended' ? ctx.resume() : Promise.resolve(); },
    enqueue(b64) {
      const bin = atob(b64);
      const n = bin.length >> 1;
      const f = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        let v = bin.charCodeAt(i * 2) | (bin.charCodeAt(i * 2 + 1) << 8);
        if (v & 0x8000) v -= 0x10000;
        f[i] = v / 32768;
      }
      const buf = ctx.createBuffer(1, n, 24000);
      buf.copyToChannel(f, 0);
      const s = ctx.createBufferSource();
      s.buffer = buf; s.connect(analyser);
      const at = Math.max(ctx.currentTime + 0.03, nextT);
      s.start(at); nextT = at + buf.duration;
      sources.add(s);
      s.onended = () => { sources.delete(s); if (!sources.size) onIdle(); };
    },
    flush() {
      sources.forEach((s) => { s.onended = null; try { s.stop(); } catch { /* ignore */ } });
      sources.clear(); nextT = 0;
    },
    close() { this.flush(); ctx.close().catch(() => {}); },
  };
}
