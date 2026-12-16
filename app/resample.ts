// Lanczos-3. Coordinates are pixel centres. Widen the kernel when reducing
// so high frequencies are filtered out before sampling the smaller grid.
function sinc(x: number) {
  if (x === 0) return 1;
  const angle = Math.PI * x;
  return Math.sin(angle) / angle;
}

export function axisWeights(input: number, output: number) {
  const step = input / output;
  const scale = Math.max(1, step);
  return Array.from({ length: output }, (_, i) => {
    if (input === output) return { start: i, weights: Float32Array.of(1) };
    const center = (i + 0.5) * step - 0.5;
    const start = Math.max(0, Math.ceil(center - 3 * scale));
    const end = Math.min(input - 1, Math.floor(center + 3 * scale));
    const weights = new Float32Array(end - start + 1);
    let total = 0;
    for (let j = start; j <= end; j++) {
      const x = (j - center) / scale;
      const w = sinc(x) * sinc(x / 3);
      weights[j - start] = w;
      total += w;
    }
    for (let j = 0; j < weights.length; j++) weights[j] /= total;
    return { start, weights };
  });
}

type Axis = ReturnType<typeof axisWeights>;

// Keep RGB premultiplied until both passes are complete. Otherwise colour
// in transparent pixels can bleed into the visible edges of a pasted PNG.
export function horizontal(row: Uint8ClampedArray, axis: Axis, out: Float32Array) {
  for (let x = 0; x < axis.length; x++) {
    const { start, weights } = axis[x];
    let r = 0, g = 0, b = 0, a = 0;
    for (let j = 0; j < weights.length; j++) {
      const p = (start + j) * 4;
      const alpha = row[p + 3] * weights[j];
      r += row[p] * alpha;
      g += row[p + 1] * alpha;
      b += row[p + 2] * alpha;
      a += alpha;
    }
    out[4*x] = r;
    out[4*x+1] = g;
    out[4*x+2] = b;
    out[4*x+3] = a;
  }
}

export function vertical(rows: Float32Array[], weights: Float32Array, out: Uint8ClampedArray) {
  for (let x = 0; x < out.length; x += 4) {
    let r = 0, g = 0, b = 0, a = 0;
    for (let j = 0; j < weights.length; j++) {
      const row = rows[j], weight = weights[j];
      r += row[x] * weight;
      g += row[x + 1] * weight;
      b += row[x + 2] * weight;
      a += row[x + 3] * weight;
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
    const delta = sign * (gain + extra);
    for (let c = i; c < i + 3; c++) out[c] = row[c] + delta;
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
    const xs = axisWeights(sw, width), ys = axisWeights(sh, height);
    const cache = new Map<number, Float32Array>();
    const pool: Float32Array[] = [];
    let strip: ImageData | undefined;
    let first = 0;
    const block = output.createImageData(width, Math.min(32, height));
    const strength = autoDetail ? 0.55 * Math.max(0, 1 - Math.min(width / sw, height / sh)) : 0;
    const lines = Array.from({ length: 3 }, () => new Uint8ClampedArray(width * 4));
    const writeLine = (y: number) => {
      const line = y % block.height;
      const destination = block.data.subarray(line * width * 4, (line + 1) * width * 4);
      const row = lines[y % 3];
      if (strength) enhanceRow(y ? lines[(y - 1) % 3] : row, row,
        y + 1 < height ? lines[(y + 1) % 3] : row, destination, strength);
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
          row = pool.pop() ?? new Float32Array(width * 4);
          const offset = (j - first) * sw * 4;
          horizontal(strip.data.subarray(offset, offset + sw * 4), xs, row);
          cache.set(j, row);
        }
        rows.push(row);
      }
      vertical(rows, weights, lines[y % 3]);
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
