/**
 * Zero-dependency RGBA PNG icon generator for LuckyNonce PWA icons
 * (180px Apple Touch Icon, 192px/512px Android standard & maskable icons).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'public', 'icons');

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 4);
    raw[rowStart] = 0; // filter type 0
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function fillRect(rgba, size, x0, y0, w, h, color) {
  const xStart = Math.max(0, Math.round(x0));
  const yStart = Math.max(0, Math.round(y0));
  const xEnd = Math.min(size, Math.round(x0 + w));
  const yEnd = Math.min(size, Math.round(y0 + h));
  for (let y = yStart; y < yEnd; y++) {
    for (let x = xStart; x < xEnd; x++) {
      const idx = (y * size + x) * 4;
      rgba[idx] = color[0];
      rgba[idx + 1] = color[1];
      rgba[idx + 2] = color[2];
      rgba[idx + 3] = color[3];
    }
  }
}

function strokeRect(rgba, size, x, y, w, h, stroke, color) {
  fillRect(rgba, size, x, y, w, stroke, color);
  fillRect(rgba, size, x, y + h - stroke, w, stroke, color);
  fillRect(rgba, size, x, y, stroke, h, color);
  fillRect(rgba, size, x + w - stroke, y, stroke, h, color);
}

function fillCircle(rgba, size, cx, cy, r, color) {
  const r2 = r * r;
  const xStart = Math.max(0, Math.floor(cx - r));
  const yStart = Math.max(0, Math.floor(cy - r));
  const xEnd = Math.min(size, Math.ceil(cx + r));
  const yEnd = Math.min(size, Math.ceil(cy + r));
  for (let y = yStart; y < yEnd; y++) {
    for (let x = xStart; x < xEnd; x++) {
      const dx = (x + 0.5) - cx;
      const dy = (y + 0.5) - cy;
      if (dx * dx + dy * dy <= r2) {
        const idx = (y * size + x) * 4;
        rgba[idx] = color[0];
        rgba[idx + 1] = color[1];
        rgba[idx + 2] = color[2];
        rgba[idx + 3] = color[3];
      }
    }
  }
}

function renderIcon(size, { maskable = false } = {}) {
  const BLACK = [0, 0, 0, 255];
  const WHITE = [255, 255, 255, 255];
  const TEAL = [94, 234, 212, 255];
  const DIM = [90, 108, 110, 255];

  const rgba = Buffer.alloc(size * size * 4);
  fillRect(rgba, size, 0, 0, size, size, BLACK);

  const boxRatio = maskable ? 0.54 : 0.72;
  const boxSize = Math.round(size * boxRatio);
  const ox = Math.round((size - boxSize) / 2);
  const oy = Math.round((size - boxSize) / 2);
  const stroke = Math.max(3, Math.round(size * (maskable ? 0.018 : 0.024)));

  // Outer block header frame (white wireframe with subtle teal outer accent on standard icon)
  if (!maskable) {
    strokeRect(rgba, size, Math.round(size * 0.05), Math.round(size * 0.05), Math.round(size * 0.90), Math.round(size * 0.90), Math.max(2, Math.round(stroke * 0.7)), DIM);
  }
  strokeRect(rgba, size, ox, oy, boxSize, boxSize, stroke, WHITE);

  // 3 horizontal rows mimicking the 80-byte Bitcoin block header
  const r1Y = oy + Math.round(boxSize * 0.28);
  const r2Y = oy + Math.round(boxSize * 0.62);
  fillRect(rgba, size, ox, r1Y, boxSize, stroke, WHITE);
  fillRect(rgba, size, ox, r2Y, boxSize, stroke, WHITE);

  // Row 1 divider: nVersion | hashPrevBlock
  const c1X = ox + Math.round(boxSize * 0.30);
  fillRect(rgba, size, c1X, oy, stroke, r1Y - oy, WHITE);

  // Row 3 dividers: nTime | nBits | nNonce
  const c3aX = ox + Math.round(boxSize * 0.33);
  const c3bX = ox + Math.round(boxSize * 0.66);
  fillRect(rgba, size, c3aX, r2Y, stroke, oy + boxSize - r2Y, WHITE);
  fillRect(rgba, size, c3bX, r2Y, stroke, oy + boxSize - r2Y, WHITE);

  // Inverted white nNonce cell (bottom-right) with dark square center + teal live pulse dot
  const nX = c3bX + stroke;
  const nY = r2Y + stroke;
  const nW = (ox + boxSize - stroke) - nX;
  const nH = (oy + boxSize - stroke) - nY;
  fillRect(rgba, size, nX, nY, nW, nH, WHITE);
  fillCircle(rgba, size, nX + nW * 0.5, nY + nH * 0.5, Math.max(3, Math.round(nW * 0.16)), BLACK);

  // Subtle decorative byte bars inside header fields
  const barH = Math.max(2, Math.round(stroke * 1.1));
  fillRect(rgba, size, ox + Math.round(boxSize * 0.08), oy + Math.round(boxSize * 0.13), Math.round(boxSize * 0.14), barH, TEAL);
  fillRect(rgba, size, c1X + Math.round(boxSize * 0.08), oy + Math.round(boxSize * 0.13), Math.round(boxSize * 0.44), barH, WHITE);
  fillRect(rgba, size, ox + Math.round(boxSize * 0.08), r1Y + Math.round(boxSize * 0.16), Math.round(boxSize * 0.72), barH, WHITE);
  fillRect(rgba, size, ox + Math.round(boxSize * 0.08), r2Y + Math.round(boxSize * 0.18), Math.round(boxSize * 0.17), barH, WHITE);
  fillRect(rgba, size, c3aX + Math.round(boxSize * 0.08), r2Y + Math.round(boxSize * 0.18), Math.round(boxSize * 0.17), barH, WHITE);

  return encodePng(size, size, rgba);
}

mkdirSync(OUT_DIR, { recursive: true });
const specs = [
  { file: 'icon-180.png', size: 180, maskable: false },
  { file: 'icon-192.png', size: 192, maskable: false },
  { file: 'icon-512.png', size: 512, maskable: false },
  { file: 'icon-maskable-192.png', size: 192, maskable: true },
  { file: 'icon-maskable-512.png', size: 512, maskable: true },
];
for (const s of specs) {
  writeFileSync(join(OUT_DIR, s.file), renderIcon(s.size, { maskable: s.maskable }));
}
console.log(`Generated ${specs.length} PNG icons in ${OUT_DIR}`);
