// Natural voices for "Read answers aloud": Kokoro, an open voice model (Apache 2.0) running on this PC through
// kokoro-js and transformers.js, the same way dictation runs Whisper. The text never leaves the computer. The model is
// downloaded once (about 160 MB, 16-bit weights) from Hugging Face into ~/.crosstalk/models, and works offline after
// that. Its voices come with kokoro-js. kokoro-js speaks English only (American and British voices).
//
// It runs on the processor. Measured on the owner's PC (2026-12-17): on the graphics card (DirectML) every version of
// the model added a steady whistle at 4.8 kHz (and 9.6 kHz) and twice the hiss; on the processor none did. There the
// 16-bit model makes speech about 5 times faster than it plays (6 s of speech in 1.2 s), as clean as the full 32-bit
// one at half the download, while the 8-bit one is about 5 times slower. CROSSTALK_SPEECH_DEVICE picks another device.

import fs from "node:fs";
import path from "node:path";

export const SPEECH_MODEL = "onnx-community/Kokoro-82M-v1.0-ONNX";
const DTYPE = "fp16";
const DEVICES = process.env.CROSSTALK_SPEECH_DEVICE ? [process.env.CROSSTALK_SPEECH_DEVICE] : ["cpu"];
// (earlier versions of CrossTalk downloaded the 8-bit model: it's deleted once this one is ready)
const OLD_FILES = ["onnx/model_quantized.onnx"];
export const MAX_SPEAK = 1000; // characters in one piece (the window sends answers a sentence or two at a time)

// The voices offered: Kokoro's English voices graded C- or better by its makers (best first). The weaker ones are left out.
export const NATURAL_VOICES = [
  ["af_heart", "Heart", "American", "woman", "A"],
  ["af_bella", "Bella", "American", "woman", "A-"],
  ["af_nicole", "Nicole", "American", "woman", "B-"],
  ["bf_emma", "Emma", "British", "woman", "B-"],
  ["af_aoede", "Aoede", "American", "woman", "C+"],
  ["af_kore", "Kore", "American", "woman", "C+"],
  ["af_sarah", "Sarah", "American", "woman", "C+"],
  ["am_michael", "Michael", "American", "man", "C+"],
  ["am_fenrir", "Fenrir", "American", "man", "C+"],
  ["am_puck", "Puck", "American", "man", "C+"],
  ["af_alloy", "Alloy", "American", "woman", "C"],
  ["af_nova", "Nova", "American", "woman", "C"],
  ["bf_isabella", "Isabella", "British", "woman", "C"],
  ["bm_george", "George", "British", "man", "C"],
  ["bm_fable", "Fable", "British", "man", "C"],
  ["af_sky", "Sky", "American", "woman", "C-"],
].map(([id, name, accent, who, grade]) => ({ id, name, accent, who, grade }));
const VOICE_IDS = new Set(NATURAL_VOICES.map((v) => v.id));

export function createSpeech({ home, onChange = () => {} }) {
  const cacheDir = path.join(home, "models");
  const marker = path.join(cacheDir, `${SPEECH_MODEL.replace(/[^\w.-]+/g, "_")}-${DTYPE}.ready`);
  let state = { status: fs.existsSync(marker) ? "downloaded" : "not-downloaded", progress: 0, error: null, device: null };
  let tts = null;
  let loading = null;
  let queue = Promise.resolve(); // (one piece at a time)

  const set = (s) => {
    state = { ...state, ...s };
    onChange(state);
  };

  // Load Kokoro (downloading it the first time), once.
  function load() {
    if (tts) return Promise.resolve(tts);
    loading ??= (async () => {
      const firstTime = !fs.existsSync(marker);
      set({ status: firstTime ? "downloading" : "loading", progress: 0, error: null });
      const { env } = await import("@huggingface/transformers");
      env.cacheDir = cacheDir;
      const { KokoroTTS } = await import("kokoro-js");
      const files = new Map(); // file → [loaded, total], for one overall percentage
      const progress_callback = (p) => {
        if (p.status !== "progress" || !p.total) return;
        files.set(p.file, [p.loaded, p.total]);
        const [loaded, total] = [...files.values()].reduce((a, b) => [a[0] + b[0], a[1] + b[1]], [0, 0]);
        const progress = Math.floor((loaded / total) * 100);
        if (progress !== state.progress) set({ progress });
      };
      let lastError;
      for (const device of DEVICES) {
        try {
          tts = await KokoroTTS.from_pretrained(SPEECH_MODEL, { dtype: DTYPE, device, progress_callback });
          set({ device });
          break;
        } catch (err) {
          lastError = err; // (this one can't run it here: try the next)
        }
      }
      if (!tts) throw lastError;
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(marker, new Date().toISOString());
      for (const f of OLD_FILES) fs.rmSync(path.join(cacheDir, ...SPEECH_MODEL.split("/"), ...f.split("/")), { force: true });
      fs.rmSync(path.join(cacheDir, `${SPEECH_MODEL.replace(/[^\w.-]+/g, "_")}.ready`), { force: true });
      set({ status: "ready", progress: 100 });
      return tts;
    })().catch((err) => {
      loading = null;
      set({ status: "error", error: `Couldn't get the natural voices ready: ${String(err.message).split("\n")[0]}` });
      throw err;
    });
    return loading;
  }

  // Text → a WAV file (16-bit, one channel), in the voice asked for.
  function speak(text, voice, speed = 1) {
    const t = String(text ?? "").trim().slice(0, MAX_SPEAK);
    const v = VOICE_IDS.has(voice) ? voice : NATURAL_VOICES[0].id;
    const s = Math.min(2, Math.max(0.5, Number(speed) || 1));
    const job = queue.then(async () => {
      const model = await load();
      if (!t) return wav(new Float32Array(0), 24000);
      // (the 16-bit model now and then makes nothing but invalid numbers, so a piece comes out silent: about 1 piece in
      // 9, for every voice, depending on the voice and the piece's length (measured 2026-12-17). Made again a touch faster
      // or slower, it comes out right; the difference can't be heard)
      let audio;
      for (const nudge of [1, 1.02, 0.98, 1.05, 0.95, 1.1, 0.9]) {
        audio = await model.generate(t, { voice: v, speed: Math.min(2, Math.max(0.5, s * nudge)) });
        if (audio.audio.every(Number.isFinite)) break;
      }
      return wav(audio.audio, audio.sampling_rate);
    });
    queue = job.catch(() => {});
    return job;
  }

  return { load, speak, state: () => state };
}

// 32-bit float samples → a 16-bit PCM WAV file.
export function wav(samples, rate) {
  const data = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) data.writeInt16LE(Number.isFinite(samples[i]) ? Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767) : 0, i * 2);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0);
  head.writeUInt32LE(36 + data.length, 4);
  head.write("WAVE", 8);
  head.write("fmt ", 12);
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); // PCM
  head.writeUInt16LE(1, 22); // one channel
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36);
  head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}
