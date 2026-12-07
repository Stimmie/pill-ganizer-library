// Streaming helpers for the generator: read the one JSON file inside an openFDA zip without unpacking it to
// disk, and split `{"meta": …, "results": [ {…}, {…} ]}` into one object at a time, so a label file of
// hundreds of megabytes never sits in memory. Node built-ins only.
import { Buffer } from 'node:buffer';
import { open } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createInflateRaw } from 'node:zlib';

const SIG_EOCD = 0x06054b50;
const SIG_EOCD64_LOCATOR = 0x07064b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;
const MAX32 = 0xffffffff;

/**
 * The first entry of a zip file whose name ends with `.json`, as a byte stream (deflate or stored). Supports
 * ZIP64 (openFDA's larger files use it).
 * @param {string} path
 * @returns {Promise<{ name: string, size: number, stream: NodeJS.ReadableStream }>}
 */
export async function openZipJsonEntry(path) {
  const fh = await open(path, 'r');
  try {
    const { size } = await fh.stat();
    const tailLen = Math.min(size, 65_557);
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, size - tailLen);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) if (tail.readUInt32LE(i) === SIG_EOCD) { eocd = i; break; }
    if (eocd < 0) throw new Error('not a zip file');
    let entries = tail.readUInt16LE(eocd + 10);
    let cdOffset = tail.readUInt32LE(eocd + 16);
    const loc = eocd - 20;
    if (loc >= 0 && tail.readUInt32LE(loc) === SIG_EOCD64_LOCATOR) {
      const rec = Buffer.alloc(56);
      await fh.read(rec, 0, 56, Number(tail.readBigUInt64LE(loc + 8)));
      if (rec.readUInt32LE(0) !== SIG_EOCD64) throw new Error('bad zip64 record');
      entries = Number(rec.readBigUInt64LE(32));
      cdOffset = Number(rec.readBigUInt64LE(48));
    }
    let pos = cdOffset;
    for (let n = 0; n < entries; n++) {
      const h = Buffer.alloc(46);
      await fh.read(h, 0, 46, pos);
      if (h.readUInt32LE(0) !== SIG_CENTRAL) throw new Error('bad central directory');
      const method = h.readUInt16LE(10);
      let compSize = h.readUInt32LE(20);
      let uncompSize = h.readUInt32LE(24);
      const nameLen = h.readUInt16LE(28);
      const extraLen = h.readUInt16LE(30);
      const commentLen = h.readUInt16LE(32);
      let localOffset = h.readUInt32LE(42);
      const rest = Buffer.alloc(nameLen + extraLen);
      await fh.read(rest, 0, rest.length, pos + 46);
      const name = rest.subarray(0, nameLen).toString('utf8');
      // ZIP64 extra field: the 64-bit values, in this order, for each 32-bit field that is 0xFFFFFFFF.
      for (let e = nameLen; e + 4 <= rest.length; ) {
        const id = rest.readUInt16LE(e);
        const len = rest.readUInt16LE(e + 2);
        if (id === 0x0001) {
          let p = e + 4;
          if (uncompSize === MAX32) { uncompSize = Number(rest.readBigUInt64LE(p)); p += 8; }
          if (compSize === MAX32) { compSize = Number(rest.readBigUInt64LE(p)); p += 8; }
          if (localOffset === MAX32) { localOffset = Number(rest.readBigUInt64LE(p)); }
        }
        e += 4 + len;
      }
      pos += 46 + nameLen + extraLen + commentLen;
      if (!name.toLowerCase().endsWith('.json')) continue;
      const lh = Buffer.alloc(30);
      await fh.read(lh, 0, 30, localOffset);
      if (lh.readUInt32LE(0) !== SIG_LOCAL) throw new Error('bad local header');
      const start = localOffset + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
      if (method !== 0 && method !== 8) throw new Error(`unsupported zip method ${method}`);
      const raw = compSize > 0 ? createReadStream(path, { start, end: start + compSize - 1 }) : createReadStream(path, { start, end: start - 1 });
      const stream = method === 8 ? raw.pipe(createInflateRaw()) : raw;
      if (method === 8) raw.on('error', (err) => stream.destroy(err));
      return { name, size: uncompSize, stream };
    }
    throw new Error('no .json file in the zip');
  } finally {
    await fh.close();
  }
}

/**
 * Yield every object of the top-level array `arrayKey` of a JSON document, parsed, one at a time.
 * Only the element being read is held in memory.
 * @param {AsyncIterable<Buffer | string>} source
 * @param {string} [arrayKey]
 */
export async function* jsonArrayObjects(source, arrayKey = 'results') {
  const decoder = new TextDecoder('utf-8');
  let depth = 0;
  let inString = false;
  let escape = false;
  /** Last string seen directly inside the top-level object (a key, or a string value). */
  let lastString = '';
  /** Capturing a top-level string: its pieces so far, and where it starts in the current chunk. */
  let strParts = null;
  let strStart = 0;
  /** 2 while inside the wanted array (its elements are at depth 3); -1 before it, -2 after it. */
  let arrayDepth = -1;
  /** Capturing an element: its pieces so far, and where it starts in the current chunk. */
  let objParts = null;
  let objStart = 0;

  function* scan(text) {
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (inString) {
        if (escape) escape = false;
        else if (c === 92) escape = true; // backslash
        else if (c === 34) {
          inString = false;
          if (strParts) {
            strParts.push(text.slice(strStart, i));
            lastString = strParts.join('');
            strParts = null;
          }
        }
        continue;
      }
      if (c === 34) {
        inString = true;
        if (depth === 1) {
          strParts = [];
          strStart = i + 1;
        }
      } else if (c === 123 || c === 91) {
        // { or [
        if (c === 91 && depth === 1 && arrayDepth === -1 && lastString === arrayKey) arrayDepth = 2;
        depth++;
        if (c === 123 && arrayDepth > 0 && depth === arrayDepth + 1 && !objParts) {
          objParts = [];
          objStart = i;
        }
      } else if (c === 125 || c === 93) {
        // } or ]
        depth--;
        if (c === 125 && objParts && depth === arrayDepth) {
          objParts.push(text.slice(objStart, i + 1));
          const json = objParts.join('');
          objParts = null;
          yield JSON.parse(json);
        } else if (c === 93 && arrayDepth > 0 && depth === arrayDepth - 1) {
          arrayDepth = -2;
        }
      }
    }
    // Carry the unfinished pieces over: they continue at index 0 of the next chunk.
    if (objParts) {
      objParts.push(text.slice(objStart));
      objStart = 0;
    }
    if (strParts) {
      strParts.push(text.slice(strStart));
      strStart = 0;
    }
  }

  for await (const chunk of source) {
    yield* scan(typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true }));
  }
  const rest = decoder.decode();
  if (rest) yield* scan(rest);
  if (objParts) throw new Error('JSON ended inside an object');
}
