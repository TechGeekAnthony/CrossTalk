// Packs the pictures (H.264) and sound (AAC) a browser made into an .mp4 file, with what a player needs at the start.

const bytesOf = (parts) => {
  const all = parts.flat(Infinity).map((p) => (typeof p === "string" ? new TextEncoder().encode(p) : typeof p === "number" ? Uint8Array.of(p) : p));
  const out = new Uint8Array(all.reduce((n, b) => n + b.length, 0));
  let at = 0;
  for (const b of all) out.set(b, at), (at += b.length);
  return out;
};
const u16 = (n) => Uint8Array.of(n >> 8, n);
const u32 = (...list) => list.map((n) => Uint8Array.of(n >>> 24, n >>> 16, n >>> 8, n));
const box = (name, ...parts) => {
  const inside = bytesOf(parts);
  return bytesOf([u32(inside.length + 8), name, inside]);
};
const full = (name, flags, ...parts) => box(name, u32(flags), ...parts);
const MATRIX = u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);

const SPEED = 1000; // (the film's own clock, in parts of a second)

// How each sample is found: lengths in time, which ones stand alone, sizes, and where they start.
function samples(track, chunks) {
  const runs = [];
  for (const s of track.samples) runs.at(-1)?.[1] === s.long ? runs.at(-1)[0]++ : runs.push([1, s.long]);
  const alone = track.samples.flatMap((s, i) => (s.key ? [i + 1] : []));
  return [
    full("stts", 0, u32(runs.length), runs.map((r) => u32(...r))),
    ...(track.video ? [full("stss", 0, u32(alone.length), u32(...alone))] : []),
    full("stsc", 0, u32(1, 1, 1, 1)),
    full("stsz", 0, u32(0, track.samples.length), u32(...track.samples.map((s) => s.data.length))),
    full("stco", 0, u32(chunks.length), u32(...chunks)),
  ];
}

// (a descriptor inside esds, which tells a player how to read AAC)
const described = (tag, ...parts) => {
  const inside = bytesOf(parts);
  return bytesOf([tag, 0x80, 0x80, 0x80, inside.length, inside]);
};
function entry({ video, sound }) {
  if (video)
    return box("avc1", u32(0), u16(0), u16(1), u32(0, 0, 0, 0), u16(video.width), u16(video.height), u32(0x480000, 0x480000, 0), u16(1), new Uint8Array(32), u16(24), u16(0xffff), box("avcC", video.about));
  return box("mp4a", u32(0), u16(0), u16(1), u32(0, 0), u16(2), u16(16), u32(0), u32(sound.rate * 65536), full("esds", 0, described(3, u16(1), 0, described(4, 0x40, 0x15, u16(0), 0, u32(sound.bitrate, sound.bitrate), described(5, sound.about)), described(6, 2))));
}

// tracks: [{ video: { width, height, about } | sound: { rate, bitrate, about }, clock, samples: [{ data, long, key }] }]
// (`about` is the description the encoder gives; `long` is in parts of `clock`)
export function toMp4(tracks) {
  const time = (t) => t.samples.reduce((n, s) => n + s.long, 0);
  const film = (t) => Math.round((time(t) / t.clock) * SPEED);
  const start = box("ftyp", "isom", u32(512), "isomiso2avc1mp41");
  // Sound and picture go in the file in the order they're played.
  const order = tracks.flatMap((t, n) => {
    let at = 0;
    return t.samples.map((s) => ({ n, data: s.data, at: (at += s.long) / t.clock }));
  }).sort((a, b) => a.at - b.at || a.n - b.n);
  const build = (from) => {
    const chunks = tracks.map(() => []);
    let at = from;
    for (const s of order) chunks[s.n].push(at), (at += s.data.length);
    const longest = Math.max(...tracks.map(film));
    return box("moov",
      full("mvhd", 0, u32(0, 0, SPEED, longest, 0x10000), u16(0x100), new Uint8Array(10), MATRIX, new Uint8Array(24), u32(tracks.length + 1)),
      tracks.map((t, n) =>
        box("trak",
          full("tkhd", 3, u32(0, 0, n + 1, 0, film(t), 0, 0), u16(0), u16(0), u16(t.video ? 0 : 0x100), u16(0), MATRIX, u32((t.video?.width ?? 0) * 65536, (t.video?.height ?? 0) * 65536)),
          box("mdia",
            full("mdhd", 0, u32(0, 0, t.clock, time(t)), u16(0x55c4), u16(0)),
            full("hdlr", 0, u32(0), t.video ? "vide" : "soun", u32(0, 0, 0), "CrossTalk", 0),
            box("minf",
              t.video ? full("vmhd", 1, new Uint8Array(8)) : full("smhd", 0, u32(0)),
              box("dinf", full("dref", 0, u32(1), full("url ", 1))),
              box("stbl", full("stsd", 0, u32(1), entry(t)), samples(t, chunks[n])))))));
  };
  const size = build(0).length; // (the same size wherever the samples start)
  const data = order.map((s) => s.data);
  return bytesOf([start, build(start.length + size + 8), u32(data.reduce((n, d) => n + d.length, 8)), "mdat", data]);
}
