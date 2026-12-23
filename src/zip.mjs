// Word, Excel and PowerPoint files are zip files with XML inside. This writes and reads just enough zip for them.

import zlib from "node:zlib";

const MAX_INSIDE = 40 * 1024 * 1024; // one file inside, unpacked (a tiny zip can unpack to something enormous)
const MAX_ALL = 64 * 1024 * 1024; // everything read from one zip together

// { "path/in/zip.xml": text or bytes } → the zip file
export function zip(files) {
  const parts = [];
  const list = [];
  let at = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content);
    const packed = zlib.deflateRawSync(data);
    const path = Buffer.from(name);
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0x0800, 6); // (names are UTF-8)
    head.writeUInt16LE(8, 8);
    head.writeUInt16LE(0x21, 12); // (1 January 1980: zip has no "no date")
    head.writeUInt32LE(zlib.crc32(data), 14);
    head.writeUInt32LE(packed.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(path.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    head.copy(entry, 6, 4, 30);
    entry.writeUInt32LE(at, 42);
    parts.push(head, path, packed);
    list.push(entry, path);
    at += head.length + path.length + packed.length;
  }
  const index = Buffer.concat(list);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(list.length / 2, 8);
  end.writeUInt16LE(list.length / 2, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, index, end]);
}

// The zip file → a Map of name → () => its bytes
export function unzip(buf) {
  let end = buf.length - 22;
  const last = Math.max(0, end - 65_535);
  while (end >= last && buf.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < last || end < 0) throw new Error("it isn't a zip file");
  const files = new Map();
  let left = MAX_ALL;
  const take = (data) => {
    if ((left -= data.length) < 0) throw new Error("there's too much in it");
    return data;
  };
  let at = buf.readUInt32LE(end + 16);
  for (let n = buf.readUInt16LE(end + 10); n > 0; n--) {
    if (buf.readUInt32LE(at) !== 0x02014b50) throw new Error("the zip file is damaged");
    const method = buf.readUInt16LE(at + 10);
    const size = buf.readUInt32LE(at + 20);
    const nameLength = buf.readUInt16LE(at + 28);
    const name = buf.toString("utf8", at + 46, at + 46 + nameLength);
    const start = buf.readUInt32LE(at + 42);
    files.set(name, () => {
      const from = start + 30 + buf.readUInt16LE(start + 26) + buf.readUInt16LE(start + 28);
      const data = buf.subarray(from, from + size);
      if (method === 0) return take(data);
      if (method === 8) return take(zlib.inflateRawSync(data, { maxOutputLength: Math.max(1, Math.min(MAX_INSIDE, left)) }));
      throw new Error("the zip file is packed in a way CrossTalk can't read");
    });
    at += 46 + nameLength + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
  }
  return files;
}
