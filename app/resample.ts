// Lanczos-3. Coordinates are pixel centres. Widen the kernel when reducing
// so high frequencies are filtered out before sampling the smaller grid.
function sinc(x: number) {
  if (x === 0) return 1;
  const angle = Math.PI * x;
  return Math.sin(angle) / angle;
}

// Mitchell-Netravali (B=0.06, C=0.47) reduces ringing around tightly spaced
// strokes. Blend near 1:1 so a small resize does not soften the image.
function mitchell(x: number) {
  const t = Math.abs(x);
  if (t < 1) return ((8.64 * t - 14.46) * t * t + 5.88) / 6;
  if (t < 2) return (((-2.88 * t + 14.46) * t - 23.28) * t + 11.76) / 6;
  return 0;
}

export function axisWeights(input: number, output: number, documentImage = false) {
  const step = input / output;
  const scale = Math.max(1, step);
  const mix = documentImage ? Math.min(1, (scale - 1) * 2) : 0;
  const radius = mix === 1 ? 2 : 3;
  return Array.from({ length: output }, (_, i) => {
    if (input === output) return { start: i, weights: Float32Array.of(1) };
    const center = (i + 0.5) * step - 0.5;
    const start = Math.max(0, Math.ceil(center - radius * scale));
    const end = Math.min(input - 1, Math.floor(center + radius * scale));
    const weights = new Float32Array(end - start + 1);
    let total = 0;
    for (let j = start; j <= end; j++) {
      const x = (j - center) / scale;
      const lanczos = mix < 1 ? sinc(x) * sinc(x / 3) : 0;
      const w = mix ? (1 - mix) * lanczos + mix * mitchell(x) : lanczos;
      weights[j - start] = w;
      total += w;
    }
    for (let j = 0; j < weights.length; j++) weights[j] /= total;
    return { start, weights };
  });
}

type Axis = ReturnType<typeof axisWeights>;

// Look for a frequently repeated, almost neutral background. Sample the
// crop without interpolation to keep white space between letters visible.
export function hasPaperBackground(sample: Uint8ClampedArray) {
  const histogram = new Uint32Array(256);
  let opaque = 0;
  for (let i = 0; i < sample.length; i += 4) {
    if (sample[i+3] < 250) continue;
    opaque++;
    const r = sample[i], g = sample[i+1], b = sample[i+2];
    if (Math.max(r, g, b) - Math.min(r, g, b) <= 24) histogram[g]++;
  }
  // Sparse ink on transparency is not a black sheet. Keep the original
  // Lanczos alpha coverage when transparent pixels dominate the crop.
  if (opaque < 64 || opaque < sample.length / 8) return false;
  for (let i = 0; i < 254; i++) {
    if (i > 65 && i < 190) continue;
    if (histogram[i] + histogram[i+1] + histogram[i+2] >= opaque * 0.32) return true;
  }
  return false;
}

// Keep RGB premultiplied until both passes are complete. Otherwise colour
// in transparent pixels can bleed into the visible edges of a pasted PNG.
export function horizontal(row: Uint8ClampedArray, axis: Axis, out: Float32Array) {
  // The optional tail stores the alpha-weighted second moment of luma.
  const moments = axis.length * 4;
  for (let x = 0; x < axis.length; x++) {
    const { start, weights } = axis[x];
    let r = 0, g = 0, b = 0, a = 0, square = 0;
    for (let j = 0; j < weights.length; j++) {
      const p = (start + j) * 4;
      const alpha = row[p + 3] * weights[j];
      r += row[p] * alpha;
      g += row[p + 1] * alpha;
      b += row[p + 2] * alpha;
      a += alpha;
      if (out.length > moments) {
        const y = luma(row, p);
        square += y * y * alpha;
      }
    }
    if (out.length > moments) out[moments+x] = square;
    out[4*x] = r;
    out[4*x+1] = g;
    out[4*x+2] = b;
    out[4*x+3] = a;
  }
}

export function vertical(rows: Float32Array[], weights: Float32Array, out: Uint8ClampedArray, variance?: Float32Array) {
  for (let x = 0; x < out.length; x += 4) {
    let r = 0, g = 0, b = 0, a = 0, square = 0;
    for (let j = 0; j < weights.length; j++) {
      const row = rows[j], weight = weights[j];
      r += row[x] * weight;
      g += row[x + 1] * weight;
      b += row[x + 2] * weight;
      a += row[x + 3] * weight;
      if (variance) square += row[out.length + x/4] * weight;
    }
    if (variance) {
      const mean = a > 0 ? (54*r + 183*g + 19*b) / (256*a) : 0;
      variance[x/4] = a > 0 ? Math.max(0, square / a - mean * mean) : 0;
    }
    out[x] = a > 0 ? r / a : 0;
    out[x + 1] = a > 0 ? g / a : 0;
    out[x + 2] = a > 0 ? b / a : 0;
    out[x + 3] = a;
  }
}

function luma(row: Uint8ClampedArray, p: number) {
  return (54 * row[p] + 183 * row[p+1] + 19 * row[p+2]) / 256;
}

// A narrow stroke has a similar background on opposite sides. A step
// edge has support on only one side. Treat light and dark strokes alike.
function strokeSupport(center: number, a: number, b: number, sign: number) {
  return Math.min((center - a) * sign, (center - b) * sign);
}

// Restore local contrast after downsampling. Limit overshoot at strong
// edges and avoid amplifying low-level noise or colour at alpha boundaries.
export function enhanceRow(above: Uint8ClampedArray, row: Uint8ClampedArray,
  below: Uint8ClampedArray, out: Uint8ClampedArray, strength: number) {
  out.set(row);
  for (let i = 0; i < row.length; i += 4) {
    const left = Math.max(0, i - 4), right = Math.min(row.length - 4, i + 4);
    if (row[i+3] !== 255 || above[i+3] !== 255 || below[i+3] !== 255 ||
        row[left+3] !== 255 || row[right+3] !== 255) continue;
    const y = luma(row, i);
    const a = luma(above, i), b = luma(below, i), l = luma(row, left), r = luma(row, right);
    const detail = y - (a + b + l + r) / 4;
    if (Math.abs(detail) <= 3) continue;
    const range = Math.max(y, a, b, l, r) - Math.min(y, a, b, l, r);
    const gain = Math.min(16, range * 0.12, (Math.abs(detail) - 3) * strength);
    const sign = Math.sign(detail);
    let support = Math.max(strokeSupport(y, a, b, sign), strokeSupport(y, l, r, sign));
    if (above[left+3] === 255 && above[right+3] === 255 &&
        below[left+3] === 255 && below[right+3] === 255) {
      support = Math.max(support,
        strokeSupport(y, luma(above, left), luma(below, right), sign),
        strokeSupport(y, luma(above, right), luma(below, left), sign));
    }
    // Prefer fine strokes on a plain background to texture in a photo.
    // Roll off near black and white to keep gaps between strokes open.
    const background = sign < 0 ? Math.max(a, b, l, r) : 255 - Math.min(a, b, l, r);
    const plain = Math.max(0, Math.min(1, (background - 180) / 65));
    const headroom = sign < 0 ? y : 255 - y;
    const extra = Math.min(24, Math.max(0, support - 10) * strength * 0.95,
      Math.max(0, headroom - gain) * 0.30) * plain;
    // An isolated line has contrast on both sides. At a one-sided step
    // limit sharpening to avoid adding a light or dark rim to a photo.
    const ridge = Math.min(1, Math.max(0, support) / Math.max(1, range * 0.42));
    // Limit isolated ringing at a large step, but preserve low-contrast
    // ridges whose neighbours agree on both sides.
    const weak = Math.max(0, Math.min(1, (support - 3) / 10));
    const texture = weak * Math.max(0, 1 - range / 80) * Math.min(6, support * strength * 0.9);
    const guard = Math.min(1, Math.max(0, (range - 66) / 45)) * (1 - ridge);
    const delta = sign * (gain + extra + texture) * (0.35 + 0.65 * ridge) * (1 - guard);
    for (let c = i; c < i + 3; c++) out[c] = row[c] + delta;
  }
}

// A high source variance signals detail lost inside one output pixel.
// Limit correction in midtones, protect transparent edges, and give
// straight uninterrupted lines more support than densely packed letters.
export function restoreStrokes(above: Uint8ClampedArray, row: Uint8ClampedArray,
  below: Uint8ClampedArray, out: Uint8ClampedArray, variance: Float32Array, amount: number) {
  out.set(row);
  for (let i = 0; i < row.length; i += 4) {
    const contrast = variance[i/4] - 48;
    if (contrast <= 0 || row[i+3] !== 255) continue;
    const left = Math.max(i - 4, 0), right = Math.min(i + 4, row.length - 4);
    if (above[i+3] !== 255 || below[i+3] !== 255 || row[left+3] !== 255 || row[right+3] !== 255 ||
        above[left+3] !== 255 || above[right+3] !== 255 || below[left+3] !== 255 || below[right+3] !== 255) continue;
    const y = luma(row, i);
    const u = luma(above, i), d = luma(below, i), l = luma(row, left), r = luma(row, right);
    const ul = luma(above, left), ur = luma(above, right), dl = luma(below, left), dr = luma(below, right);
    const around = (u + d + l + r + ul + ur + dl + dr) / 8;
    const tone = 0.35 * y + 0.65 * around - 127.5;
    const sign = tone > 0 ? -1 : 1;
    const ink = sign < 0 ? 255 - y : y;
    if (ink <= 0 || ink >= 215) continue;
    const support = Math.max(
      strokeSupport(y, u, d, sign) - Math.abs(l-y) - Math.abs(r-y),
      strokeSupport(y, l, r, sign) - Math.abs(u-y) - Math.abs(d-y),
      strokeSupport(y, ul, dr, sign) - Math.abs(ur-y) - Math.abs(dl-y),
      strokeSupport(y, ur, dl, sign) - Math.abs(ul-y) - Math.abs(dr-y));
    // Reduce the boost where adjacent strokes meet. Reserve the full
    // correction for a clear ridge against a contrasting background.
    const line = Math.min(1, Math.max(0, (support - 8) / 28));
    const gain = amount * Math.min(1, Math.abs(tone) / 33) * Math.min(
      (0.7 + 0.4*line) * ink, (0.20 + 0.17*line) * (215 - ink), (0.75 + 0.75*line) * contrast / 255);
    // Move away from the background along the existing colour direction.
    const edge = Math.min(15, Math.max(-15, (y - around) * 0.14))
      * amount * (1 - line) * Math.min(1, contrast / 250, (215 - ink) / 30);
    // Lines between two samples have less peak contrast. Restrict the
    // correction to narrow strokes and leave flat midtones unchanged.
    const peak = Math.max(0, Math.min(1, (sign * (y - around) - 2) / 12));
    const fine = amount * peak * Math.min(1, Math.abs(tone) / 54) *
      Math.min(12, ink * 0.46, contrast / 480, Math.max(0, 65 - ink) * 0.42);
    const factor = Math.max(0, 1 + (gain + fine + sign * edge) / ink);
    const background = sign < 0 ? 255 : 0;
    for (let c = i; c < i + 3; c++) out[c] = background + (row[c] - background) * factor;
  }
}

// Read only narrow strips of the original, reusing horizontally filtered
// scanlines. A full floating-point iPad photo would take hundreds of MB.
export async function resizeCrop(image: HTMLImageElement, sx: number, sy: number,
  sw: number, sh: number, width: number, height: number, signal?: AbortSignal, autoDetail = true) {
  const source = document.createElement("canvas");
  const result = document.createElement("canvas");
  source.width = sw;
  source.height = Math.min(sh, 64);
  result.width = width;
  result.height = height;
  try {
    const input = source.getContext("2d", { willReadFrequently: true });
    const output = result.getContext("2d");
    if (!input || !output) throw new Error("Canvasを利用できません");
    const reduction = Math.max(0, 1 - Math.min(width / sw, height / sh));
    let documentImage = false;
    if (autoDetail && reduction > 0 && width <= sw && height <= sh) {
      const w = Math.min(sw, 127), h = Math.min(sh, 61);
      input.imageSmoothingEnabled = false;
      input.drawImage(image, sx, sy, sw, sh, 0, 0, w, h);
      documentImage = hasPaperBackground(input.getImageData(0, 0, w, h).data);
    }
    const xs = axisWeights(sw, width, documentImage), ys = axisWeights(sh, height, documentImage);
    const cache = new Map<number, Float32Array>();
    const pool: Float32Array[] = [];
    let strip: ImageData | undefined;
    let first = 0;
    const block = output.createImageData(width, Math.min(32, height));
    const strength = autoDetail ? 0.55 * reduction : 0;
    const variance = documentImage ? Array.from({ length: 3 }, () => new Float32Array(width)) : null;
    const lines = Array.from({ length: 3 }, () => new Uint8ClampedArray(width * 4));
    const writeLine = (y: number) => {
      const line = y % block.height;
      const destination = block.data.subarray(line * width * 4, (line + 1) * width * 4);
      const row = lines[y % 3];
      const prev = y ? lines[(y - 1) % 3] : row;
      const next = y + 1 < height ? lines[(y + 1) % 3] : row;
      if (variance) restoreStrokes(prev, row, next, destination, variance[y % 3], Math.min(1, 3 * reduction));
      else if (strength) enhanceRow(prev, row, next, destination, strength);
      else destination.set(row);
      if (line === block.height - 1 || y === height - 1) output.putImageData(block, 0, y - line);
    };
    let lastYield = performance.now();
    for (let y = 0; y < height; y++) {
      const { start, weights } = ys[y];
      for (const [key, row] of cache) {
        if (key >= start) break;
        cache.delete(key);
        pool.push(row);
      }
      const rows = [];
      for (let j = start; j < start + weights.length; j++) {
        let row = cache.get(j);
        if (!row) {
          if (!strip || j >= first + strip.height) {
            first = j;
            const count = Math.min(source.height, sh - first);
            input.clearRect(0, 0, sw, count);
            input.drawImage(image, sx, sy + first, sw, count, 0, 0, sw, count);
            strip = input.getImageData(0, 0, sw, count);
          }
          row = pool.pop() ?? new Float32Array(width * (documentImage ? 5 : 4));
          const offset = (j - first) * sw * 4;
          horizontal(strip.data.subarray(offset, offset + sw * 4), xs, row);
          cache.set(j, row);
        }
        rows.push(row);
      }
      vertical(rows, weights, lines[y % 3], variance?.[y % 3]);
      // Wait for the next row before enhancing the previous one.
      if (y > 0) writeLine(y - 1);
      if (y === height - 1) writeLine(y);
      if (performance.now() - lastYield > 18) {
        await new Promise(resolve => setTimeout(resolve, 0));
        if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
        lastYield = performance.now();
      }
    }
    return result;
  } catch (error) {
    result.width = 0;
    throw error;
  } finally {
    source.width = 0;
  }
}
