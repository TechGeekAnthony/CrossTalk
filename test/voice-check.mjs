// A by-hand check of dictation with real speech (not part of `npm test`: the first run downloads Whisper, about 1 GB).
//
//   node test/voice-check.mjs path\to\speech.wav
//
// The .wav must be 16 kHz, 16-bit, one channel (what Windows' built-in voice can record). It prints what Whisper heard
// and how long that took, the first time (loading Whisper) and the second (already loaded).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createVoice, SAMPLE_RATE } from "../src/voice.mjs";

function readWav(file) {
  const b = fs.readFileSync(file);
  if (b.toString("ascii", 0, 4) !== "RIFF" || b.toString("ascii", 8, 12) !== "WAVE") throw new Error("not a .wav file");
  let at = 12;
  let fmt = null;
  while (at < b.length) {
    const id = b.toString("ascii", at, at + 4);
    const size = b.readUInt32LE(at + 4);
    if (id === "fmt ") fmt = { channels: b.readUInt16LE(at + 10), rate: b.readUInt32LE(at + 12), bits: b.readUInt16LE(at + 22) };
    if (id === "data") {
      if (!fmt || fmt.channels !== 1 || fmt.rate !== SAMPLE_RATE || fmt.bits !== 16) throw new Error("the .wav must be 16 kHz, 16-bit, mono");
      const n = size / 2;
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) out[i] = b.readInt16LE(at + 8 + i * 2) / 32768;
      return out;
    }
    at += 8 + size + (size % 2);
  }
  throw new Error("no audio in the .wav file");
}

const samples = readWav(process.argv[2]);
const voice = createVoice({
  home: process.env.CROSSTALK_HOME || path.join(os.homedir(), ".crosstalk"),
  onChange: (s) => s.status === "downloading" && s.progress % 10 === 0 && process.stdout.write(`downloading ${s.progress}%\r`),
});
console.log(`model: ${voice.model}, audio: ${(samples.length / SAMPLE_RATE).toFixed(1)} s`);
for (const run of ["first", "second"]) {
  const t = Date.now();
  const text = await voice.transcribe(samples, "en");
  console.log(`${run} (${((Date.now() - t) / 1000).toFixed(1)} s): ${text}`);
}
