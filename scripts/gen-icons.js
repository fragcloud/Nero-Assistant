'use strict';

/**
 * Generate the Tauri/bundle icons without external dependencies.
 * Usage: node scripts/gen-icons.js
 */

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const OUT = path.resolve(__dirname, '..', 'src-tauri', 'icons');

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const typeBuffer = Buffer.from(type, 'ascii');
  const output = Buffer.allocUnsafe(12 + data.length);
  output.writeUInt32BE(data.length, 0);
  typeBuffer.copy(output, 4);
  data.copy(output, 8);
  output.writeUInt32BE(crc32(output.subarray(4, 8 + data.length)), 8 + data.length);
  return output;
}

/** Rounded orb: sky outer disc, white inner disc, transparent corners. */
function orbPixels(size) {
  const raw = Buffer.allocUnsafe(size * (1 + size * 4));
  const center = (size - 1) / 2;
  const outer = size * 0.44;
  const inner = size * 0.2;
  for (let y = 0; y < size; y += 1) {
    const row = y * (1 + size * 4);
    raw[row] = 0;
    for (let x = 0; x < size; x += 1) {
      const dx = x - center;
      const dy = y - center;
      const distance = Math.sqrt(dx * dx + dy * dy);
      const offset = row + 1 + x * 4;
      if (distance > outer) {
        raw[offset] = 0;
        raw[offset + 1] = 0;
        raw[offset + 2] = 0;
        raw[offset + 3] = 0;
      } else if (distance <= inner) {
        raw[offset] = 255;
        raw[offset + 1] = 255;
        raw[offset + 2] = 255;
        raw[offset + 3] = 255;
      } else {
        raw[offset] = 14;
        raw[offset + 1] = 165;
        raw[offset + 2] = 233;
        raw[offset + 3] = 255;
      }
    }
  }
  return raw;
}

function png(size) {
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(orbPixels(size), { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** ICO container with one PNG-compressed 256x256 entry (Windows Vista+). */
function ico(pngBuffer, size = 256) {
  const header = Buffer.allocUnsafe(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);
  const entry = Buffer.allocUnsafe(16);
  entry[0] = size >= 256 ? 0 : size;
  entry[1] = size >= 256 ? 0 : size;
  entry[2] = 0;
  entry[3] = 0;
  entry.writeUInt16LE(1, 4);
  entry.writeUInt16LE(32, 6);
  entry.writeUInt32LE(pngBuffer.length, 8);
  entry.writeUInt32LE(22, 12);
  return Buffer.concat([header, entry, pngBuffer]);
}

fs.mkdirSync(OUT, { recursive: true });
const sizes = [32, 128, 256];
for (const size of sizes) {
  const file = path.join(OUT, size === 32 ? '32x32.png' : size === 128 ? '128x128.png' : '128x128@2x.png');
  fs.writeFileSync(file, png(size));
  console.log(`wrote ${path.relative(process.cwd(), file)}`);
}
const icon256 = png(256);
fs.writeFileSync(path.join(OUT, 'icon.png'), icon256);
fs.writeFileSync(path.join(OUT, 'icon.ico'), ico(icon256));
console.log(`wrote ${path.relative(process.cwd(), path.join(OUT, 'icon.png'))}`);
console.log(`wrote ${path.relative(process.cwd(), path.join(OUT, 'icon.ico'))}`);
