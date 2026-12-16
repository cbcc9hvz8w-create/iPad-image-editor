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

// Read only narrow strips of the original, reusing horizontally filtered
// scanlines. A full floating-point iPad photo would take hundreds of MB.
export async function resizeCrop(image: HTMLImageElement, sx: number, sy: number,
  sw: number, sh: number, width: number, height: number, signal?: AbortSignal) {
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
      const line = y % block.height;
      vertical(rows, weights, block.data.subarray(line * width * 4, (line + 1) * width * 4));
      if (line === block.height - 1 || y === height - 1) output.putImageData(block, 0, y - line);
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
