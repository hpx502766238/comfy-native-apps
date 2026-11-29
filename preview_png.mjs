// Downscale a PNG so it can be attached inline without blowing up a client's
// context. ComfyUI's SaveImage writes plain 8-bit, non-interlaced PNG (RGB or
// RGBA), which is all this decodes; any other PNG (16-bit, interlaced, …) is
// left untouched rather than risking a broken preview. Encoding uses the
// standard per-row filter heuristic plus zlib level 9, so it stays dependency
// free — no sharp / canvas / ImageMagick on the MCP host.
import zlib from 'node:zlib';

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function readChunks(buf) {
  const out = new Map();
  for (let off = 8; off + 12 <= buf.length;) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    if (off + 12 + len > buf.length) return null;
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IDAT') {
      const list = out.get('IDAT') ?? [];
      list.push(data);
      out.set('IDAT', list);
    } else if (type === 'IHDR' || type === 'PLTE') out.set(type, data);
    off += 12 + len;
  }
  return out;
}

function unfilter(raw, w, h, bpp, stride) {
  const out = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) return null;
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const row = out.subarray(y * stride, (y + 1) * stride);
    const prev = y ? out.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? row[x - bpp] : 0;
      const b = prev ? prev[x] : 0;
      const c = prev && x >= bpp ? prev[x - bpp] : 0;
      const v = src[x] + (ft === 0 ? 0 : ft === 1 ? a : ft === 2 ? b : ft === 3 ? (a + b) >> 1 : paeth(a, b, c));
      row[x] = v & 0xff;
    }
  }
  return out;
}

// RGB triples, alpha dropped: these are previews of opaque photographs, and
// keeping the alpha channel only inflates the encoded size.
function toRgb(px, w, h, color, palette) {
  const n = w * h;
  const rgb = Buffer.alloc(n * 3);
  if (color === 2 || color === 6) {
    const step = color === 6 ? 4 : 3;
    for (let i = 0; i < n; i++) {
      rgb[i * 3] = px[i * step];
      rgb[i * 3 + 1] = px[i * step + 1];
      rgb[i * 3 + 2] = px[i * step + 2];
    }
  } else if (color === 3) {
    for (let i = 0; i < n; i++) {
      const p = px[i] * 3;
      rgb[i * 3] = palette[p];
      rgb[i * 3 + 1] = palette[p + 1];
      rgb[i * 3 + 2] = palette[p + 2];
    }
  } else {
    for (let i = 0; i < n; i++) {
      const g = px[i * (color === 4 ? 2 : 1)];
      rgb[i * 3] = rgb[i * 3 + 1] = rgb[i * 3 + 2] = g;
    }
  }
  return rgb;
}

function decode(buf) {
  if (!buf.subarray(0, 8).equals(SIG)) return null;
  const c = readChunks(buf);
  const ihdr = c?.get('IHDR');
  if (!ihdr || ihdr.length < 13) return null;
  const w = ihdr.readUInt32BE(0), h = ihdr.readUInt32BE(4);
  const depth = ihdr[8], color = ihdr[9], interlace = ihdr[12];
  if (!w || !h || depth !== 8 || interlace !== 0 || !CHANNELS[color]) return null;
  const palette = c.get('PLTE');
  if (color === 3 && !palette) return null;
  const stride = w * CHANNELS[color];
  const raw = zlib.inflateSync(Buffer.concat(c.get('IDAT')), { maxOutputLength: stride * h + h });
  const px = unfilter(raw, w, h, Math.max(1, Math.ceil(CHANNELS[color] * depth / 8)), stride);
  return px ? { w, h, rgb: toRgb(px, w, h, color, palette) } : null;
}

function downscale(src, w, h, tw, th) {
  const out = Buffer.alloc(tw * th * 3);
  const xs = new Int32Array(tw + 1), ys = new Int32Array(th + 1);
  for (let x = 0; x <= tw; x++) xs[x] = Math.floor(x * w / tw);
  for (let y = 0; y <= th; y++) ys[y] = Math.floor(y * h / th);
  for (let y = 0; y < th; y++) {
    for (let x = 0; x < tw; x++) {
      let r = 0, g = 0, b = 0, n = 0;
      for (let sy = ys[y]; sy < ys[y + 1]; sy++) {
        for (let sx = xs[x], o = sy * w * 3 + sx * 3; sx < xs[x + 1]; sx++, o += 3) {
          r += src[o]; g += src[o + 1]; b += src[o + 2]; n++;
        }
      }
      const o = (y * tw + x) * 3;
      out[o] = Math.round(r / n);
      out[o + 1] = Math.round(g / n);
      out[o + 2] = Math.round(b / n);
    }
  }
  return out;
}

function encode(w, h, rgb) {
  const stride = w * 3;
  const raw = Buffer.alloc((stride + 1) * h);
  const prev = Buffer.alloc(stride);
  const cand = Array.from({ length: 5 }, () => Buffer.alloc(stride));
  for (let y = 0; y < h; y++) {
    const row = rgb.subarray(y * stride, (y + 1) * stride);
    let best = 0, bestSum = Infinity;
    for (let f = 0; f < 5; f++) {
      const c = cand[f];
      let sum = 0;
      for (let x = 0; x < stride; x++) {
        const a = x >= 3 ? row[x - 3] : 0;
        const b = prev[x];
        const cc = x >= 3 ? prev[x - 3] : 0;
        const v = (row[x] - (f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : paeth(a, b, cc))) & 0xff;
        c[x] = v;
        sum += v < 128 ? v : 256 - v;
      }
      if (sum < bestSum) { bestSum = sum; best = f; }
    }
    raw[y * (stride + 1)] = best;
    cand[best].copy(raw, y * (stride + 1) + 1);
    row.copy(prev);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'latin1');
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  return Buffer.concat([
    SIG,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Returns the re-encoded PNG bytes, or null when the image is already inside
// both budgets (nothing worth doing) or its format is not supported.
export function shrinkPng(buf, { maxSide = 1024, maxPixels = 1100000, maxBytes = 1500000 } = {}) {
  const img = decode(buf);
  if (!img) return null;
  let scale = Math.min(1, maxSide / Math.max(img.w, img.h), Math.sqrt(maxPixels / (img.w * img.h)));
  if (scale >= 1 && buf.length <= maxBytes) return null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const tw = Math.max(1, Math.round(img.w * scale));
    const th = Math.max(1, Math.round(img.h * scale));
    const out = encode(tw, th, scale >= 1 ? img.rgb : downscale(img.rgb, img.w, img.h, tw, th));
    if (out.length <= maxBytes || (tw <= 64 && th <= 64)) return out;
    // Still too heavy at this size: shrink further and try again.
    scale *= Math.max(0.5, Math.min(0.9, Math.sqrt(maxBytes / out.length) * 0.95));
  }
  return null;
}
