// Dictation: OpenAI's Whisper speech recognition, running on this PC (transformers.js with ONNX Runtime). The user's
// voice never leaves the computer. The model is downloaded once, the first time the mic is used, from Hugging Face
// (where OpenAI's open Whisper models are published) into ~/.crosstalk/models, and works offline after that.
//
// The window records the microphone as plain 16 kHz audio (what Whisper listens at) and sends it here; this turns it
// into text, with punctuation, in whatever language was spoken. Long recordings are handled in 30-second pieces.
//
// The model: Whisper large-v3-turbo, OpenAI's most accurate fast Whisper, with 8-bit weights (about 1 GB to download)
// so it runs quickly on an ordinary processor. CROSSTALK_WHISPER picks another (onnx-community/whisper-small, ...).

import fs from "node:fs";
import path from "node:path";

export const MODEL = process.env.CROSSTALK_WHISPER || "onnx-community/whisper-large-v3-turbo";
const DTYPE = { encoder_model: "q8", decoder_model_merged: "q8" };
// Where Whisper runs. On Windows, the graphics card first (through DirectML, which works with any DirectX 12 card):
// on the owner's PC that turned 9 seconds of speech into text in 0.8 s instead of 4.5 s on the processor. If the card
// can't run it, the processor, which works everywhere. CROSSTALK_WHISPER_DEVICE=cpu (or dml) picks one.
const DEVICES = process.env.CROSSTALK_WHISPER_DEVICE ? [process.env.CROSSTALK_WHISPER_DEVICE] : process.platform === "win32" ? ["dml", "cpu"] : ["cpu"];
export const SAMPLE_RATE = 16000;
export const MAX_SECONDS = 5 * 60;

export function createVoice({ home, onChange = () => {} }) {
  const cacheDir = path.join(home, "models");
  const marker = path.join(cacheDir, `${MODEL.replace(/[^\w.-]+/g, "_")}.ready`);
  let state = { status: fs.existsSync(marker) ? "downloaded" : "not-downloaded", progress: 0, error: null };
  let pipe = null;
  let loading = null;

  const set = (s) => {
    state = { ...state, ...s };
    onChange(state);
  };

  // Load Whisper (downloading it the first time), once.
  function load() {
    if (pipe) return Promise.resolve(pipe);
    loading ??= (async () => {
      const firstTime = !fs.existsSync(marker);
      set({ status: firstTime ? "downloading" : "loading", progress: 0, error: null });
      const { pipeline, env } = await import("@huggingface/transformers");
      env.cacheDir = cacheDir;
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
          pipe = await pipeline("automatic-speech-recognition", MODEL, { dtype: DTYPE, device, progress_callback });
          set({ device });
          break;
        } catch (err) {
          lastError = err; // (this one can't run it here: try the next)
        }
      }
      if (!pipe) throw lastError;
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(marker, new Date().toISOString());
      set({ status: "ready", progress: 100 });
      return pipe;
    })().catch((err) => {
      loading = null;
      set({ status: "error", error: `Couldn't get speech recognition ready: ${String(err.message).split("\n")[0]}` });
      throw err;
    });
    return loading;
  }

  // Audio (16 kHz, one channel, 32-bit float samples) → text.
  async function transcribe(samples, language) {
    const whisper = await load();
    if (samples.length < SAMPLE_RATE * 0.3) return ""; // (a click, not speech)
    const lang = /^[a-z]{2,3}$/.test(language ?? "") ? language : undefined;
    const out = await whisper(samples, { chunk_length_s: 30, stride_length_s: 5, ...(lang ? { language: lang, task: "transcribe" } : {}) });
    return cleanUp(String(out?.text ?? ""));
  }

  return { load, transcribe, state: () => state, model: MODEL };
}

// Whisper sometimes "hears" these in silence; on their own they're never what the user said.
const HALLUCINATIONS = /^(\s*(thank you( for watching)?|thanks for watching|you|bye|\[blank_audio\]|\(.*?\)|\.)[.!]?\s*)+$/i;
export function cleanUp(text) {
  const t = text.replace(/\s+/g, " ").trim();
  return HALLUCINATIONS.test(t) ? "" : t;
}
