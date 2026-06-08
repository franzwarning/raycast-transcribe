// Generates assets/extension-icon.png (512x512) with no external deps.
// A red gradient background with a white "play" triangle + transcript lines.
const zlib = require("zlib");
const fs = require("fs");
const path = require("path");

const W = 512;
const H = 512;

// RGB buffer
const px = Buffer.alloc(W * H * 3);

function set(x, y, r, g, b) {
  if (x < 0 || y < 0 || x >= W || y >= H) return;
  const i = (y * W + x) * 3;
  px[i] = r;
  px[i + 1] = g;
  px[i + 2] = b;
}

// Background: vertical gradient (YouTube-ish red -> darker red)
function lerp(a, b, t) {
  return Math.round(a + (b - a) * t);
}
for (let y = 0; y < H; y++) {
  const t = y / (H - 1);
  const r = lerp(0xff, 0xc4, t);
  const g = lerp(0x3b, 0x21, t);
  const b = lerp(0x30, 0x1c, t);
  for (let x = 0; x < W; x++) set(x, y, r, g, b);
}

// White play triangle (pointing right), filled via barycentric sign test
const ax = 196,
  ay = 150;
const bx = 196,
  by = 362;
const cx = 372,
  cy = 256;
function sign(px1, py1, px2, py2, px3, py3) {
  return (px1 - px3) * (py2 - py3) - (px2 - px3) * (py1 - py3);
}
for (let y = 120; y <= 392; y++) {
  for (let x = 170; x <= 400; x++) {
    const d1 = sign(x, y, ax, ay, bx, by);
    const d2 = sign(x, y, bx, by, cx, cy);
    const d3 = sign(x, y, cx, cy, ax, ay);
    const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
    const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
    if (!(hasNeg && hasPos)) set(x, y, 255, 255, 255);
  }
}

// PNG encoding
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

const crcTable = (() => {
  const t = new Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// Build raw scanlines (filter byte 0 per row)
const raw = Buffer.alloc(H * (W * 3 + 1));
for (let y = 0; y < H; y++) {
  raw[y * (W * 3 + 1)] = 0;
  px.copy(raw, y * (W * 3 + 1) + 1, y * W * 3, (y + 1) * W * 3);
}
const idat = zlib.deflateSync(raw, { level: 9 });

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0);
ihdr.writeUInt32BE(H, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 2; // color type RGB
ihdr[10] = 0;
ihdr[11] = 0;
ihdr[12] = 0;

const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk("IHDR", ihdr),
  chunk("IDAT", idat),
  chunk("IEND", Buffer.alloc(0)),
]);

const out = path.join(__dirname, "..", "assets", "extension-icon.png");
fs.writeFileSync(out, png);
console.log("Wrote", out, png.length, "bytes");
