// Turns notes an AI writes into real sound, for .wav files and for the sound in a video. Only notes are read here:
// nothing an AI writes is run.
//
//   tempo 120
//   piano vol 70: C4:1 E4:.5 [C4 E4 G4]:2 -:1      (note:beats, a chord, a rest)
//   drums x4: kick:1 hat:.5 hat:.5 snare:1         (x4: four times)
//   ---                                            (the next section starts)
//   sine: 300>900:2                                (a slide, in Hz)

export const MAX_SECONDS = 180;
const MAX_NOTES = 20_000;
const MAX_WORK = 4000; // seconds of notes in all, those at the same time included

// How each instrument sounds. tones: [times the note's pitch, loudness, seconds to fade], each with its overtones.
const OVER = (n, f) => Array.from({ length: n }, (_, i) => f(i + 1));
const SINE = [1];
const INSTRUMENTS = {
  piano: { over: [1, 0.5, 0.3, 0.2, 0.12, 0.08, 0.05], tones: [[1, 1, 1.5]], attack: 0.004, release: 0.12, low: true },
  guitar: { over: OVER(12, (n) => Math.abs(Math.sin(n * 0.7)) / n), tones: [[1, 1, 0.9]], attack: 0.003, release: 0.1, low: true },
  bell: { over: SINE, tones: [[1, 1, 1.8], [2.76, 0.5, 1.1], [5.4, 0.25, 0.5], [8.93, 0.1, 0.25]], attack: 0.002, release: 0.9 },
  bass: { over: [1, 0.6, 0.3, 0.15, 0.08], tones: [[1, 1.2, 2]], attack: 0.006, release: 0.07 },
  organ: { over: [1, 0.6, 0.3, 0.25, 0, 0.15, 0, 0.1], tones: [[1, 0.6]], attack: 0.02, release: 0.08 },
  strings: { over: OVER(14, (n) => 1 / n ** 1.3), tones: [[0.997, 0.35], [1, 0.35], [1.003, 0.35]], attack: 0.12, release: 0.25 },
  pad: { over: OVER(6, (n) => 1 / n ** 1.8), tones: [[0.995, 0.35], [1, 0.35], [1.005, 0.35]], attack: 0.5, release: 0.7 },
  flute: { over: [1, 0.25, 0.08], tones: [[1, 0.8]], attack: 0.06, release: 0.1, vibrato: 0.004 },
  brass: { over: [1, 0.8, 0.7, 0.5, 0.35, 0.2, 0.1], tones: [[1, 0.5]], attack: 0.05, release: 0.1 },
  synth: { over: OVER(11, (n) => (n % 2 ? 1 / n : 0.25 / n)), tones: [[0.998, 0.4], [1.002, 0.4]], attack: 0.01, release: 0.1 },
  sine: { over: SINE, tones: [[1, 0.8]], attack: 0.006, release: 0.04 },
  triangle: { over: OVER(9, (n) => (n % 2 ? 1 / n ** 2 : 0)), tones: [[1, 0.8]], attack: 0.006, release: 0.04 },
  square: { over: OVER(15, (n) => (n % 2 ? 1 / n : 0)), tones: [[1, 0.4]], attack: 0.004, release: 0.03 },
  saw: { over: OVER(16, (n) => 1 / n), tones: [[1, 0.4]], attack: 0.004, release: 0.03 },
  noise: { noise: true, attack: 0.02, release: 0.12 },
  drums: { drums: true },
};
const ALSO = { harp: "guitar", pluck: "guitar", bells: "bell", celesta: "bell", violin: "strings", cello: "strings", choir: "pad", trumpet: "brass", lead: "synth", sawtooth: "saw", whistle: "flute", drum: "drums" };
// drum → seconds
const DRUMS = { kick: 0.4, snare: 0.22, hat: 0.06, openhat: 0.35, clap: 0.2, tom: 0.35, shaker: 0.09, cymbal: 1.6, boom: 2, crackle: 1.2, rocket: 1 };
export const INSTRUMENT_NAMES = Object.keys(INSTRUMENTS);
export const DRUM_NAMES = Object.keys(DRUMS);

const STEPS = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 };
function pitch(s) {
  const note = /^([a-g])([#b♯♭]?)(-?\d)$/i.exec(s);
  if (note) return 440 * 2 ** ((STEPS[note[1].toLowerCase()] + (/[#♯]/.test(note[2]) ? 1 : note[2] ? -1 : 0) + (Number(note[3]) + 1) * 12 - 69) / 12);
  const hz = /^(\d+(?:\.\d+)?)(?:hz)?$/i.exec(s);
  return hz && Number(hz[1]) >= 16 && Number(hz[1]) <= 14_000 ? Number(hz[1]) : null;
}
function beats(s) {
  const m = /^(\d*\.?\d+)(?:\/(\d+))?$/.exec(s);
  const n = m ? Number(m[1]) / Number(m[2] ?? 1) : NaN;
  return n > 0 && n <= 400 ? n : null;
}

// The notes as written → { notes: [{ at, long, kind, from, to, drum, vol, pan }], seconds }
export function parseSound(text) {
  let tempo = 120;
  let start = 0; // (of this section)
  let end = 0;
  let work = 0;
  const notes = [];
  const wrong = (line, what) => new Error(`line ${line + 1} of its notes ${what}`);
  String(text ?? "").split(/\r?\n/).forEach((raw, n) => {
    const line = raw.trim();
    if (!line || /^(#|\/\/)/.test(line) || /^(title|key|time|composer|author)\b/i.test(line)) return;
    if (/^-{3,}$/.test(line)) return void (start = end);
    const speed = /^(?:tempo|bpm)\s*[:=]?\s*(\d+(?:\.\d+)?)/i.exec(line);
    if (speed) return void (tempo = Math.min(400, Math.max(20, Number(speed[1]))));
    const part = /^([a-z]+)([^:\[\]]*):(.*)$/i.exec(line);
    if (!part) throw wrong(n, "isn't a part, like piano: C4:1");
    const name = part[1].toLowerCase();
    const kind = INSTRUMENTS[name] ? name : ALSO[name];
    if (!kind) throw wrong(n, `has an instrument CrossTalk doesn't know (${name.slice(0, 20)})`);
    const times = Math.min(200, Math.max(1, Number(/\bx\s?(\d+)/i.exec(part[2])?.[1] ?? 1)));
    const vol = Math.min(100, Number(/\bvol(?:ume)?\s*=?\s*(\d+)/i.exec(part[2])?.[1] ?? 70)) / 100;
    const pan = Math.max(-1, Math.min(1, Number(/\bpan\s*=?\s*(-?\d+)/i.exec(part[2])?.[1] ?? 0) / 100));
    const tokens = part[3].replace(/\|/g, " ").match(/\[[^\]]*\](?::[\d./]+)?|[^\s[\]]+/g) ?? [];
    let at = start;
    for (let time = 0; time < times; time++)
      for (const t of tokens) {
        const [, what, length] = /^(\[[^\]]*\]|[^:]+)(?::(.+))?$/.exec(t) ?? [];
        const count = length === undefined ? 1 : beats(length);
        if (!what || !count) throw wrong(n, `has something that isn't a note (${t.slice(0, 20)})`);
        const long = (count * 60) / tempo;
        for (const one of what.replace(/^\[|\]$/g, "").split(/[\s,]+/).filter(Boolean)) {
          if (/^(-|_|r|rest)$/i.test(one)) continue;
          const note = { at, long, kind, vol, pan };
          if (kind === "drums") {
            if (!DRUMS[one.toLowerCase()]) throw wrong(n, `has a drum CrossTalk doesn't know (${one.slice(0, 20)})`);
            Object.assign(note, { drum: one.toLowerCase(), long: DRUMS[one.toLowerCase()] });
          } else if (kind !== "noise") {
            const [from, to] = one.split(">").map(pitch);
            if (!from || to === null) throw wrong(n, `has something that isn't a note (${one.slice(0, 20)})`);
            Object.assign(note, { from, to: to ?? from });
          }
          notes.push(note);
          work += note.long;
          if (notes.length > MAX_NOTES || work > MAX_WORK) throw new Error("it has too many notes");
        }
        at += long;
        if (at > MAX_SECONDS) throw new Error(`it's longer than ${MAX_SECONDS / 60} minutes`);
      }
    end = Math.max(end, at);
  });
  if (!notes.length) throw new Error("there are no notes in it");
  return { notes, seconds: end };
}

// (a breath now and then, so the window or the chat never waits for it; a timer would be slow in a hidden window)
const breath = () =>
  new Promise((done) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => (port1.close(), done());
    port2.postMessage(0);
  });

const TABLE = 2048;
function makeTable(over, most) {
  const t = new Float32Array(TABLE + 1);
  let sum = 0;
  over.forEach((loud, i) => {
    if (!loud || i >= most) return;
    sum += loud;
    for (let n = 0; n <= TABLE; n++) t[n] += loud * Math.sin((2 * Math.PI * (i + 1) * n) / TABLE);
  });
  return t.map((v) => v / Math.max(1, sum * 0.6));
}

// → { rate, left, right }: samples from -1 to 1. (`long`: exactly this many seconds, for a video)
export async function renderSound({ notes, seconds }, { rate = 44_100, long = null } = {}) {
  const size = Math.round((long ?? seconds + 1.2) * rate);
  const [left, right] = [new Float32Array(size), new Float32Array(size)];
  const tables = new Map();
  let seed = 7;
  const hiss = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) | 0) / 2147483648);
  let since = Date.now();
  for (const note of notes) {
    if (Date.now() - since > 12) {
      await breath();
      since = Date.now();
    }
    const first = Math.round(note.at * rate);
    const out = (i, v) => {
      left[i] += v * (note.pan > 0 ? 1 - note.pan : 1);
      right[i] += v * (note.pan < 0 ? 1 + note.pan : 1);
    };
    if (note.drum) {
      playDrum(note, first, Math.min(size - first, Math.round(note.long * rate)), rate, out, hiss);
      continue;
    }
    const how = INSTRUMENTS[note.kind];
    const count = Math.min(size - first, Math.round((note.long + how.release * 5) * rate));
    const shape = (s) => (s < how.attack ? s / how.attack : 1) * (s > note.long ? Math.exp((note.long - s) / how.release) : 1);
    if (how.noise) {
      let soft = 0;
      for (let i = 0; i < count; i++) out(first + i, (soft += (hiss() - soft) * 0.35) * shape(i / rate) * note.vol * 0.5);
      continue;
    }
    for (const [times, loud, fade] of how.tones) {
      const from = (note.from * times * TABLE) / rate;
      const to = (note.to * times * TABLE) / rate;
      const most = Math.floor(rate / 2 / (Math.max(note.from, note.to) * times));
      if (most < 1) continue;
      const key = `${note.kind} ${Math.min(most, how.over.length)}`;
      if (!tables.has(key)) tables.set(key, makeTable(how.over, most));
      const table = tables.get(key);
      const dies = fade && fade * (how.low ? Math.min(2.5, Math.max(0.35, Math.sqrt(262 / note.from))) : 1);
      let p = 0;
      for (let i = 0; i < count; i++) {
        const s = i / rate;
        const whole = Math.floor(p);
        const v = table[whole] + (table[whole + 1] - table[whole]) * (p - whole);
        out(first + i, v * loud * note.vol * 0.3 * shape(s) * (dies ? Math.exp(-s / dies) : 1));
        let step = from === to ? from : from * (to / from) ** Math.min(1, s / note.long);
        if (how.vibrato) step *= 1 + how.vibrato * Math.sin(2 * Math.PI * 5 * s);
        p = (p + step) % TABLE;
      }
    }
  }
  await room(left, rate, 0);
  await room(right, rate, 23);
  let peak = 0;
  for (let i = 0; i < size; i++) peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
  const level = peak ? 0.89 / peak : 0;
  const end = Math.min(size, Math.round(rate * 0.25)); // (never a click at the end)
  for (let i = 0; i < size; i++) {
    const k = level * Math.min(1, (size - 1 - i) / end);
    left[i] *= k;
    right[i] *= k;
  }
  return { rate, left, right };
}

function playDrum({ drum, vol, long }, first, count, rate, out, hiss) {
  let p = 0;
  let low = 0;
  let spark = 0;
  const turn = (hz) => Math.sin((p += (2 * Math.PI * hz) / rate));
  for (let i = 0; i < count; i++) {
    const s = i / rate;
    const n = hiss();
    low += (n - low) * 0.12;
    const high = n - low;
    const gone = (t) => Math.exp(-s / t);
    let v = 0;
    if (drum === "kick") v = turn(45 + 90 * gone(0.035)) * gone(0.13) * 1.3;
    else if (drum === "snare") v = high * gone(0.06) * 0.7 + turn(190) * gone(0.05) * 0.5;
    else if (drum === "hat") v = high * gone(0.015) * 0.45;
    else if (drum === "openhat") v = high * gone(0.1) * 0.4;
    else if (drum === "shaker") v = high * Math.sin(Math.PI * Math.min(1, s / 0.09)) * 0.3;
    else if (drum === "clap") v = high * (s < 0.03 ? Math.exp(-(s % 0.01) / 0.004) : Math.exp(-(s - 0.03) / 0.05)) * 0.7;
    else if (drum === "tom") v = turn(90 + 80 * gone(0.06)) * gone(0.12);
    else if (drum === "cymbal") v = high * gone(0.45) * 0.45;
    else if (drum === "boom") v = low * gone(0.5) * 2.2 + turn(32 + 60 * gone(0.08)) * gone(0.3);
    else if (drum === "rocket") v = (turn(600 + 1100 * (s / long)) * 0.25 + high * 0.08) * Math.sin(Math.PI * Math.min(1, s / long));
    else {
      if (Math.abs(hiss()) > 0.9985) spark = 1; // (crackle)
      spark *= 0.994;
      v = high * spark * gone(0.5) * 1.2;
    }
    out(first + i, v * vol * Math.min(1, (count - i) / (rate * 0.005)));
  }
}

// A little of the sound of a room, so it isn't dry.
async function room(samples, rate, offset) {
  const wet = new Float32Array(samples.length);
  for (const ms of [29.7, 37.1, 41.1, 43.7]) {
    const d = Math.round(((ms + offset / 30) * rate) / 1000);
    const line = new Float32Array(d);
    for (let i = 0, k = 0; i < samples.length; i++, k = k + 1 === d ? 0 : k + 1) {
      const y = line[k];
      line[k] = samples[i] + y * 0.74;
      wet[i] += y;
    }
    await breath();
  }
  for (let i = 0; i < samples.length; i++) samples[i] += wet[i] * 0.05;
}

// A .wav file: 16 bits, both sides.
export function toWav({ rate, left, right }) {
  const bytes = new Uint8Array(44 + left.length * 4);
  const view = new DataView(bytes.buffer);
  const word = (at, s) => [...s].forEach((c, i) => (bytes[at + i] = c.charCodeAt(0)));
  word(0, "RIFF");
  view.setUint32(4, bytes.length - 8, true);
  word(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 2, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  word(36, "data");
  view.setUint32(40, left.length * 4, true);
  for (let i = 0; i < left.length; i++) {
    view.setInt16(44 + i * 4, Math.max(-1, Math.min(1, left[i])) * 32767, true);
    view.setInt16(46 + i * 4, Math.max(-1, Math.min(1, right[i])) * 32767, true);
  }
  return bytes;
}
export const makeWav = async (text) => toWav(await renderSound(parseSound(text)));
