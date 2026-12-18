// Hands-free voice: hearing when someone starts and stops talking, and which AI a spoken message is for. (Only the
// sums; the window's app.js has the microphone. The tests run this too.)

const RATE = 16000;
const FRAME = 480; // 30 ms of sound at a time

// Give it the microphone's sound as it comes (16 kHz samples, in pieces of any size). `onSpeech(samples)` gets each
// thing said, once the talking stops for `pause` seconds, with a moment from before it so the first word isn't cut.
export function createListener({ onSpeech, onLevel = () => {}, pause = 1.4, longest = 240 }) {
  let rest = new Float32Array(0);
  let floor = 0.004; // (how loud the room is when nobody's talking: followed as it changes)
  let frames = [];
  let recent = []; // (the last few frames: loud or not)
  let talking = false;
  let loud = 0; // frames with a voice in them, in what's being said
  let quiet = 0; // frames since the last one
  let levels = []; // (how loud the last 2 seconds were)
  const PRE = 14; // (about 0.4 s kept from before the talking starts)

  function reset() {
    rest = new Float32Array(0);
    frames = [];
    recent = [];
    levels = [];
    talking = false;
    loud = quiet = 0;
  }
  function frame(f) {
    let sum = 0;
    for (const x of f) sum += x * x;
    const rms = Math.sqrt(sum / f.length);
    const bar = Math.max(0.01, Math.min(0.06, floor * 3), floor * 1.6);
    const isLoud = rms > (talking ? bar * 0.7 : bar);
    // (the room's own noise: learned quickly when it gets quieter, slowly when it gets louder)
    if (!talking) floor += (rms - floor) * (rms < floor ? 0.2 : isLoud ? 0.004 : 0.03);
    else {
      // (talking has gaps in it; a noise that never lets up, like a fan switched on, is the room)
      levels.push(rms);
      if (levels.length > 67) levels.shift();
      if (levels.length === 67) floor = Math.max(floor, Math.min(...levels));
    }
    onLevel(Math.min(1, rms / 0.15), talking);
    frames.push(f);
    if (!talking) {
      recent.push(isLoud);
      if (recent.length > 10) recent.shift();
      if (recent.filter(Boolean).length >= 6) {
        talking = true;
        loud = 6;
        quiet = 0;
      } else if (frames.length > PRE) frames.shift();
      return;
    }
    if (isLoud) loud++, (quiet = 0);
    else quiet++;
    if (quiet * FRAME >= pause * RATE || frames.length * FRAME >= longest * RATE) {
      const said = new Float32Array(frames.length * FRAME);
      frames.forEach((x, i) => said.set(x, i * FRAME));
      const enough = loud >= 8; // (a cough or a door, not words)
      reset();
      if (enough) onSpeech(said);
    }
  }
  return {
    reset,
    talking: () => talking,
    push(chunk) {
      const all = new Float32Array(rest.length + chunk.length);
      all.set(rest);
      all.set(chunk, rest.length);
      let at = 0;
      for (; at + FRAME <= all.length; at += FRAME) {
        const was = talking;
        frame(all.slice(at, at + FRAME));
        if (was && !talking) return; // (said: the rest of this piece is let go)
      }
      rest = all.slice(at);
    },
  };
}

// "Claude, what do you think?" said aloud is for Claude, as "@Claude, …" is typed. Only at the start, and only when the
// name is called ("Claude, …", "Okay, Claude, …", "Hey Claude …"), not when it's talked about ("Okay, Claude said…").
const HEARD_AS = { claude: ["claude", "claud", "clawd", "claude code"], codex: ["codex", "codecs", "code x", "chatgpt", "chat gpt"], gemini: ["gemini"], grok: ["grok", "grock", "groc"], everyone: ["everyone", "everybody"] };
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export function callNames(text, agents) {
  const names = new Map([["everyone", "everyone"], ["everybody", "everyone"]]);
  for (const a of agents) for (const h of HEARD_AS[a.id] ?? [a.name.toLowerCase()]) names.set(h, a.name);
  const name = `(?:${[...names.keys()].sort((a, b) => b.length - a.length).map(escape).join("|")})`;
  const list = `${name}(?:(?:\\s*,\\s*(?:and\\s+)?|\\s+and\\s+)${name})*`;
  const m = text.match(new RegExp(`^\\s*(?:(?:hey|hi|hello)\\b[\\s,]+(${list})(?![\\w'’])|(?:(?:ok|okay)\\b[\\s,]+)?(${list})\\s*[,:.!?])`, "i"));
  if (!m) return text;
  const called = m[1] ?? m[2];
  const at = text.indexOf(called);
  return text.slice(0, at) + called.replace(new RegExp(name, "gi"), (n) => `@${names.get(n.toLowerCase())}`) + text.slice(at + called.length);
}

export const saysGoodbye = (text) => /^\s*(hang up|end (the )?(call|conversation)|stop listening)\s*[.!]?\s*$/i.test(text);
