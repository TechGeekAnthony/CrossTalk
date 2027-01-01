// Makes a real .mp4 from a video an AI wrote: `const video = { width, height, fps, seconds, sound }` and draw(ctx, t). Its code
// runs only in the closed frame (film.html). What comes back is pictures, which are packed into a video here, on this PC.

import { toMp4 } from "./mp4.js";
import { parseSound, renderSound } from "./sound.js";

const MAX_BYTES = 22 * 1024 * 1024;
const WAIT = 20_000; // for one picture
const WHOLE = 5 * 60_000; // for all of them
const RATE = 48_000;

const within = (n, low, high, usual) => (Number.isFinite(n) ? Math.min(high, Math.max(low, n)) : usual);
export function shapeOf(v) {
  let width = within(v?.width, 64, 1920, 1280);
  let height = within(v?.height, 64, 1920, 720);
  const k = Math.min(1, Math.sqrt((1920 * 1080) / (width * height)));
  [width, height] = [width, height].map((n) => Math.round((n * k) / 2) * 2);
  return { width, height, fps: Math.round(within(v?.fps, 10, 60, 30)), seconds: within(v?.seconds, 0.5, 60, 8) };
}

// The AI's code in its closed frame, asked for one picture at a time.
async function openFilm(code) {
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts");
  frame.hidden = true;
  frame.src = "/film.html";
  const { port1: port, port2 } = new MessageChannel();
  let next = null;
  const told = (data) => (next?.(data), (next = null));
  const hear = (e) => e.source === frame.contentWindow && told({ wrong: String(e.data?.wrong ?? "its code stopped").slice(0, 300) });
  const close = () => (removeEventListener("message", hear), port.close(), frame.remove());
  const answer = () =>
    new Promise((done, fail) => {
      const late = setTimeout(() => fail(new Error("its drawing took too long")), WAIT);
      next = (data) => (clearTimeout(late), data?.wrong ? fail(new Error(`its code has a mistake (${String(data.wrong).replace(/^Uncaught /, "").slice(0, 200)})`)) : done(data));
    });
  port.onmessage = ({ data }) => told(data);
  addEventListener("message", hear);
  try {
    await new Promise((done) => ((frame.onload = done), document.body.append(frame)));
    const first = answer();
    frame.contentWindow.postMessage({ code: code.replace(/^export\s+(default\s+)?/gm, "") }, "*", [port2]);
    const { video } = await first;
    const shape = shapeOf(video);
    port.postMessage({ size: shape });
    return {
      shape,
      sound: typeof video?.sound === "string" ? video.sound : "",
      close,
      async picture(n) {
        const got = answer();
        port.postMessage({ n });
        const { picture } = await got;
        if (!(picture instanceof ImageBitmap) || picture.width !== shape.width || picture.height !== shape.height) throw new Error("its drawing didn't come out");
        return picture;
      },
    };
  } catch (err) {
    close();
    throw err;
  }
}

const bytes = (b) => (b instanceof ArrayBuffer ? new Uint8Array(b) : new Uint8Array(b.buffer, b.byteOffset, b.byteLength)).slice();
// An encoder that keeps what it makes: { encoder, samples, about() }
function keeper(Kind, take) {
  const samples = [];
  let about = null;
  let broke = null;
  const encoder = new Kind({
    error: (err) => (broke = err),
    output: (chunk, meta) => {
      if (meta?.decoderConfig?.description) about = bytes(meta.decoderConfig.description);
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      samples.push({ data, key: chunk.type === "key", ...take(chunk) });
    },
  });
  const check = () => {
    if (broke) throw new Error("this PC couldn't pack the video");
  };
  return { encoder, samples, check, about: () => (check(), about) };
}

async function pictureCoder({ width, height, fps, seconds }) {
  if (!globalThis.VideoEncoder) throw new Error("this browser can't make videos. The CrossTalk desktop app can");
  const bitrate = Math.round(Math.min(width * height * fps * 0.18, (MAX_BYTES * 8) / seconds - 200_000, 12e6));
  for (const hardwareAcceleration of ["prefer-software", "no-preference"])
    for (const codec of ["avc1.64002a", "avc1.4d002a", "avc1.42002a", "avc1.42001f"]) {
      const how = { codec, width, height, framerate: fps, bitrate, hardwareAcceleration, avc: { format: "avc" } };
      if ((await VideoEncoder.isConfigSupported(how).catch(() => null))?.supported) return how;
    }
  throw new Error("this browser can't make .mp4 videos. The CrossTalk desktop app can");
}

async function soundTrack(notes, seconds) {
  const { left, right } = await renderSound(parseSound(notes), { rate: RATE, long: seconds });
  const how = { codec: "mp4a.40.2", sampleRate: RATE, numberOfChannels: 2, bitrate: 160_000 };
  if (!globalThis.AudioEncoder || !(await AudioEncoder.isConfigSupported(how).catch(() => null))?.supported) throw new Error("this browser can't add sound to a video");
  const kept = keeper(AudioEncoder, () => ({ long: 1024 }));
  kept.encoder.configure(how);
  const size = Math.floor(left.length / 1024) * 1024; // (whole packets, so it never ends after the pictures)
  for (let at = 0; at < size; at += RATE) {
    const count = Math.min(RATE, size - at);
    const data = new Float32Array(count * 2);
    data.set(left.subarray(at, at + count), 0);
    data.set(right.subarray(at, at + count), count);
    const part = new AudioData({ format: "f32-planar", sampleRate: RATE, numberOfFrames: count, numberOfChannels: 2, timestamp: Math.round((at / RATE) * 1e6), data });
    kept.encoder.encode(part);
    part.close();
  }
  await kept.encoder.flush();
  const about = kept.about();
  kept.encoder.close();
  return { sound: { rate: RATE, bitrate: how.bitrate, about }, clock: RATE, samples: kept.samples };
}

// → { data, silent } (silent: why its sound isn't in it). going(0…1) says how far it is.
export async function makeFilm(code, going = () => {}) {
  const film = await openFilm(code);
  let kept = null;
  try {
    const { shape } = film;
    const how = await pictureCoder(shape);
    kept = keeper(VideoEncoder, () => ({ long: 1000 }));
    kept.encoder.configure(how);
    const count = Math.max(1, Math.round(shape.seconds * shape.fps));
    const end = Date.now() + WHOLE;
    for (let n = 0; n < count; n++) {
      const picture = await film.picture(n);
      const one = new VideoFrame(picture, { timestamp: Math.round((n * 1e6) / shape.fps), duration: Math.round(1e6 / shape.fps) });
      picture.close();
      kept.check();
      kept.encoder.encode(one, { keyFrame: n % (shape.fps * 2) === 0 });
      one.close();
      while (kept.encoder.encodeQueueSize > 4) await new Promise((done) => kept.encoder.addEventListener("dequeue", done, { once: true }));
      if (Date.now() > end) throw new Error("its drawing took too long");
      going((n + 1) / count);
    }
    await kept.encoder.flush();
    const tracks = [{ video: { ...shape, about: kept.about() }, clock: shape.fps * 1000, samples: kept.samples }];
    let silent = "";
    if (film.sound) {
      try {
        tracks.push(await soundTrack(film.sound, shape.seconds));
      } catch (err) {
        silent = err.message;
      }
    }
    return { data: toMp4(tracks), silent };
  } finally {
    film.close();
    if (kept && kept.encoder.state !== "closed") kept.encoder.close();
  }
}
