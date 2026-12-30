import { resizeCrop } from "./resample.ts";
export type Crop = { x: number; y: number; w: number; h: number };
export type Transform = { x: number; y: number; scale: number; rotation: number; flipX: boolean; flipY: boolean; straighten: number };
export type Filters = { brightness: number; contrast: number; grayscale: number; saturation: number; invert: boolean; sharpen: number };
export type OutputSettings = {
  format: "image/png" | "image/jpeg";
  quality: number;
  exif: "keep" | "remove";
  background: "#ffffff" | "#000000";
  targetBytes: number;
  filenameMode: "original" | "suffix" | "sequence";
  suffix: string;
};
export type EditState = {
  preserveEdges?: boolean;
  crop: Crop;
  outputWidth: number;
  outputHeight: number;
  lockAspect: boolean;
  transform: Transform;
  filters: Filters;
  output: OutputSettings;
};
export type PlacedImage<T> = {
  source: T; x: number; y: number; width: number; height: number; scale: number;
};
export type SourceImage = {
  layers?: PlacedImage<File>[];
  file: File;
  image: HTMLImageElement;
  width: number;
  height: number;
  url: string;
  exif: Uint8Array | null;
};

export const FULL_CROP: Crop = { x: 0, y: 0, w: 1, h: 1 };
export const DEFAULT_TRANSFORM: Transform = { x: 0, y: 0, scale: 1, rotation: 0, flipX: false, flipY: false, straighten: 0 };
export const DEFAULT_FILTERS: Filters = { brightness: 100, contrast: 100, grayscale: 0, saturation: 100, invert: false, sharpen: 0 };
export const DEFAULT_OUTPUT: OutputSettings = {
  format: "image/png", quality: 0.9, exif: "remove", background: "#ffffff", targetBytes: 0,
  filenameMode: "suffix", suffix: "edited",
};

export function createInitialEdit(width: number, height: number, recent?: Partial<OutputSettings>, crop: Crop = FULL_CROP): EditState {
  return {
    crop: { ...crop },
    outputWidth: Math.max(1, Math.round(width * crop.w)),
    outputHeight: Math.max(1, Math.round(height * crop.h)),
    lockAspect: true,
    transform: { ...DEFAULT_TRANSFORM }, filters: { ...DEFAULT_FILTERS },
    output: { ...DEFAULT_OUTPUT, ...recent },
  };
}

export function cloneEdit(edit: EditState): EditState {
  return JSON.parse(JSON.stringify(edit)) as EditState;
}

export function flattenCanvasScaleToPixels(edit: EditState): EditState {
  const rawScale = Number.isFinite(edit.transform.scale) ? edit.transform.scale : 1;
  const scale = Math.max(0.01, rawScale);
  const hasCanvasPlacement = Math.abs(edit.transform.x) > 0.0001
    || Math.abs(edit.transform.y) > 0.0001
    || Math.abs(scale - 1) > 0.0001;
  if (!hasCanvasPlacement) return edit;
  return {
    ...edit,
    outputWidth: Math.max(1, Math.round(edit.outputWidth * scale)),
    outputHeight: Math.max(1, Math.round(edit.outputHeight * scale)),
    transform: { ...edit.transform, x: 0, y: 0, scale: 1 },
  };
}

export function dimensionsForLongEdge(longEdge: number, aspect: number) {
  return aspect >= 1
    ? { width: Math.max(1, Math.round(longEdge)), height: Math.max(1, Math.round(longEdge / aspect)) }
    : { width: Math.max(1, Math.round(longEdge * aspect)), height: Math.max(1, Math.round(longEdge)) };
}

export function cropPixelDimensions(width: number, height: number, crop: Crop) {
  return { width: Math.max(1, Math.round(width * crop.w)), height: Math.max(1, Math.round(height * crop.h)) };
}

function extractExif(buffer: ArrayBuffer): Uint8Array | null {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 4 < bytes.length && bytes[offset] === 0xff) {
    const marker = bytes[offset + 1];
    if (marker === 0xda || marker === 0xd9) break;
    const length = (bytes[offset + 2] << 8) | bytes[offset + 3];
    if (length < 2 || offset + 2 + length > bytes.length) break;
    if (marker === 0xe1 && length >= 8) {
      const sig = String.fromCharCode(...bytes.slice(offset + 4, offset + 10));
      if (sig === "Exif\u0000\u0000") return bytes.slice(offset, offset + length + 2);
    }
    offset += length + 2;
  }
  return null;
}

export async function loadImageFile(file: File): Promise<SourceImage> {
  if (file.size <= 0) throw new DOMException("画像ファイルが空です", "NotReadableError");
  // EXIF is stored near the beginning of JPEG files. Reading only the header
  // prevents large source images from being copied into memory in full.
  const buffer = await file.slice(0, Math.min(file.size, 2 * 1024 * 1024)).arrayBuffer();
  const url = URL.createObjectURL(file);
  const image = new Image();
  image.decoding = "async";
  try {
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new DOMException("画像を読み込めませんでした", "NotSupportedError"));
      image.src = url;
    });
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
  if (!Number.isFinite(image.naturalWidth) || !Number.isFinite(image.naturalHeight) || image.naturalWidth <= 0 || image.naturalHeight <= 0) {
    URL.revokeObjectURL(url);
    throw new DOMException("画像データが不正です", "NotSupportedError");
  }
  return { file, image, width: image.naturalWidth, height: image.naturalHeight, url, exif: extractExif(buffer) };
}

function applySharpen(canvas: HTMLCanvasElement, amount: number) {
  if (amount <= 0) return;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return;
  const width = canvas.width;
  const height = canvas.height;
  const strength = Math.min(1, amount / 100);
  const center = 1 + 4 * strength;
  const tileHeight = Math.max(32, Math.min(384, Math.floor(2_000_000 / Math.max(1, width))));
  let previousOriginalRow: Uint8ClampedArray | null = null;
  for (let writeTop = 0; writeTop < height; writeTop += tileHeight) {
    const writeHeight = Math.min(tileHeight, height - writeTop);
    const readTop = Math.max(0, writeTop - 1);
    const readBottom = Math.min(height, writeTop + writeHeight + 1);
    const source = ctx.getImageData(0, readTop, width, readBottom - readTop);
    if (previousOriginalRow && writeTop > 0) source.data.set(previousOriginalRow, 0);
    const finalWrittenLocalRow = writeTop - readTop + writeHeight - 1;
    previousOriginalRow = source.data.slice(finalWrittenLocalRow * width * 4, (finalWrittenLocalRow + 1) * width * 4);
    const out = new ImageData(new Uint8ClampedArray(source.data), width, source.height);
    const s = source.data;
    const d = out.data;
    const localStart = writeTop - readTop;
    const localEnd = localStart + writeHeight;
    for (let y = Math.max(1, localStart); y < Math.min(source.height - 1, localEnd); y += 1) {
      for (let x = 1; x < width - 1; x += 1) {
        const i = (y * width + x) * 4;
        // A transparent neighbour has no meaningful straight RGB value.
        // Excluding it avoids bright outlines on cut-outs and pasted PNGs.
        if (s[i + 3] !== 255 || s[i - 4 + 3] !== 255 || s[i + 4 + 3] !== 255 ||
            s[i - width * 4 + 3] !== 255 || s[i + width * 4 + 3] !== 255) continue;
        for (let c = 0; c < 3; c += 1) {
          d[i + c] = Math.max(0, Math.min(255,
            s[i + c] * center - strength * (s[i - 4 + c] + s[i + 4 + c] + s[i - width * 4 + c] + s[i + width * 4 + c])));
        }
      }
    }
    ctx.putImageData(out, 0, readTop, 0, localStart, width, writeHeight);
  }
}

export function contentBoundsFromRgba(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  threshold = 26,
): Crop {
  if (width < 3 || height < 3 || pixels.length < width * height * 4) return { ...FULL_CROP };
  const cornerSize = Math.max(1, Math.min(8, Math.floor(Math.min(width, height) * 0.03)));
  const corners = [[0, 0], [width - cornerSize, 0], [0, height - cornerSize], [width - cornerSize, height - cornerSize]];
  let red = 0; let green = 0; let blue = 0; let alpha = 0; let samples = 0;
  for (const [startX, startY] of corners) {
    for (let y = startY; y < startY + cornerSize; y += 1) {
      for (let x = startX; x < startX + cornerSize; x += 1) {
        const index = (y * width + x) * 4;
        red += pixels[index]; green += pixels[index + 1]; blue += pixels[index + 2]; alpha += pixels[index + 3]; samples += 1;
      }
    }
  }
  const background = [red / samples, green / samples, blue / samples, alpha / samples];
  const differs = (x: number, y: number) => {
    const index = (y * width + x) * 4;
    if (pixels[index + 3] < 16 && background[3] < 16) return false;
    return Math.max(
      Math.abs(pixels[index] - background[0]),
      Math.abs(pixels[index + 1] - background[1]),
      Math.abs(pixels[index + 2] - background[2]),
      Math.abs(pixels[index + 3] - background[3]),
    ) > threshold;
  };
  const minimumRowPixels = Math.max(2, Math.round(width * 0.012));
  const minimumColumnPixels = Math.max(2, Math.round(height * 0.012));
  let top = 0; let bottom = height - 1; let left = 0; let right = width - 1;
  const rowHasContent = (y: number) => {
    let count = 0;
    for (let x = 0; x < width; x += 1) if (differs(x, y) && ++count >= minimumRowPixels) return true;
    return false;
  };
  const columnHasContent = (x: number) => {
    let count = 0;
    for (let y = top; y <= bottom; y += 1) if (differs(x, y) && ++count >= minimumColumnPixels) return true;
    return false;
  };
  while (top < bottom && !rowHasContent(top)) top += 1;
  while (bottom > top && !rowHasContent(bottom)) bottom -= 1;
  while (left < right && !columnHasContent(left)) left += 1;
  while (right > left && !columnHasContent(right)) right -= 1;
  const detectedWidth = right - left + 1;
  const detectedHeight = bottom - top + 1;
  if (detectedWidth < width * 0.08 || detectedHeight < height * 0.08) return { ...FULL_CROP };
  if (left <= 1 && top <= 1 && right >= width - 2 && bottom >= height - 2) return { ...FULL_CROP };
  return { x: left / width, y: top / height, w: detectedWidth / width, h: detectedHeight / height };
}

export function detectContentCrop(source: SourceImage, maxEdge = 512): Crop {
  const scale = Math.min(1, maxEdge / Math.max(source.width, source.height));
  const width = Math.max(1, Math.round(source.width * scale));
  const height = Math.max(1, Math.round(source.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width; canvas.height = height;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return { ...FULL_CROP };
  context.drawImage(source.image, 0, 0, width, height);
  const bounds = contentBoundsFromRgba(context.getImageData(0, 0, width, height).data, width, height);
  canvas.width = 0;
  return bounds;
}

export function renderCanvas(
  source: SourceImage,
  edit: EditState,
  options: { before?: boolean; maxEdge?: number; width?: number; height?: number; scaled?: HTMLCanvasElement } = {},
): HTMLCanvasElement {
  const before = Boolean(options.before);
  let targetW = options.width ?? (before ? source.width : edit.outputWidth);
  let targetH = options.height ?? (before ? source.height : edit.outputHeight);
  if (options.maxEdge && Math.max(targetW, targetH) > options.maxEdge) {
    const ratio = options.maxEdge / Math.max(targetW, targetH);
    targetW = Math.max(1, Math.round(targetW * ratio));
    targetH = Math.max(1, Math.round(targetH * ratio));
  }
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(targetW));
  canvas.height = Math.max(1, Math.round(targetH));
  const ctx = canvas.getContext("2d", { alpha: true });
  if (!ctx) throw new Error("Canvasを利用できません");
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  if (before) {
    const fit = Math.min(canvas.width / source.width, canvas.height / source.height);
    const w = source.width * fit;
    const h = source.height * fit;
    ctx.drawImage(source.image, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
    return canvas;
  }

  const crop = edit.crop;
  const sx = Math.round(crop.x * source.width);
  const sy = Math.round(crop.y * source.height);
  const sw = Math.max(1, Math.round(crop.w * source.width));
  const sh = Math.max(1, Math.round(crop.h * source.height));
  const t = edit.transform;
  const f = edit.filters;
  ctx.save();
  ctx.translate(canvas.width * (0.5 + t.x), canvas.height * (0.5 + t.y));
  ctx.rotate(((t.rotation + t.straighten) * Math.PI) / 180);
  ctx.scale(t.scale * (t.flipX ? -1 : 1), t.scale * (t.flipY ? -1 : 1));
  ctx.filter = `brightness(${f.brightness}%) contrast(${f.contrast}%) grayscale(${f.grayscale}%) saturate(${f.saturation}%) invert(${f.invert ? 100 : 0}%)`;
  if (options.scaled) ctx.drawImage(options.scaled, -canvas.width / 2, -canvas.height / 2);
  else ctx.drawImage(source.image, sx, sy, sw, sh, -canvas.width / 2, -canvas.height / 2, canvas.width, canvas.height);
  ctx.restore();
  if (f.sharpen > 0) applySharpen(canvas, f.sharpen);
  return canvas;
}

export function canvasBlob(canvas: HTMLCanvasElement, type: "image/png" | "image/jpeg", quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("書き出しに失敗しました")), type, quality));
}

export type ExportResult = { blob: Blob; width: number; height: number; quality: number; targetMet: boolean };

// Snap shared edges, not centres or widths. Adjacent layers must meet on
// the same output pixel even when the scale is a non-integer ratio.
export function layerBounds(layer: PlacedImage<unknown>, origin = { x: 0, y: 0 }, rx = 1, ry = 1) {
  const halfWidth = layer.width * layer.scale / 2;
  const halfHeight = layer.height * layer.scale / 2;
  const left = Math.round((layer.x - halfWidth - origin.x) * rx);
  const top = Math.round((layer.y - halfHeight - origin.y) * ry);
  const right = Math.round((layer.x + halfWidth - origin.x) * rx);
  const bottom = Math.round((layer.y + halfHeight - origin.y) * ry);
  // Subpixel layers belong to the pixel containing their centre. This
  // also prevents an off-screen sliver from reappearing at the origin.
  return {
    x: left === right ? Math.floor((layer.x - origin.x) * rx) : left,
    y: top === bottom ? Math.floor((layer.y - origin.y) * ry) : top,
    width: Math.max(1, right - left),
    height: Math.max(1, bottom - top),
  };
}

// Bound the working set of horizontal scanlines for extreme aspect changes.
function exceedsRowBudget(width: number, sourceHeight: number, outputHeight: number) {
  return width * Math.ceil(6 * Math.max(1, sourceHeight / outputHeight) + 1) > 2_000_000;
}

// Render from the original layers once at the final resolution. A canvas
// clipped at the viewport keeps a zoomed layer from allocating a huge bitmap.
export async function renderLayers(layers: PlacedImage<File | SourceImage>[],
  frame: { x: number; y: number; width: number; height: number },
  width: number, height: number, signal?: AbortSignal, autoDetail = true) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const rx = width / frame.width, ry = height / frame.height;
  try {
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvasを利用できません");
    ctx.imageSmoothingQuality = "high";
    for (const layer of layers) {
      if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
      const { x, y, width: w, height: h } = layerBounds(layer, frame, rx, ry);
      const left = Math.max(0, x), top = Math.max(0, y);
      const visible = {
        x: left - x, y: top - y,
        width: Math.min(width, x + w) - left, height: Math.min(height, y + h) - top,
      };
      if (visible.width <= 0 || visible.height <= 0) continue;

      // While editing a saved collage, decode only the current layer.
      const input = layer.source;
      const image = "image" in input ? input : await loadImageFile(input);
      try {
        if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
        if ((w === image.width && h === image.height) ||
            exceedsRowBudget(visible.width, image.height, h)) {
          ctx.drawImage(image.image, x, y, w, h);
          continue;
        }
        const part = await resizeCrop(image.image, 0, 0, image.width, image.height,
          w, h, signal, autoDetail, visible);
        try {
          ctx.drawImage(part, left, top);
        } finally {
          part.width = 0;
        }
      } finally {
        if (image !== input) URL.revokeObjectURL(image.url);
      }
    }
    return canvas;
  } catch (error) {
    canvas.width = 0;
    throw error;
  }
}

async function renderExport(source: SourceImage, edit: EditState, width: number, height: number, signal?: AbortSignal) {
  const { crop, transform, filters } = edit;
  const sx = Math.round(crop.x * source.width), sy = Math.round(crop.y * source.height);
  const sw = Math.min(source.width - sx, Math.max(1, Math.round(crop.w * source.width)));
  const sh = Math.min(source.height - sy, Math.max(1, Math.round(crop.h * source.height)));
  if (![width, height].every(n => Number.isInteger(n) && n > 0) || width * height > 64_000_000 || Math.max(width, height) > 32767) throw Error("Canvas size");
  // Native drawing preserves 1:1 edits and avoids excessive scanline caches.
  if ((sw === width && sh === height) || exceedsRowBudget(width, sh, height)) {
    return renderCanvas(source, edit, { width, height });
  }
  const scaled = source.layers?.length
    ? await renderLayers(source.layers, { x: sx, y: sy, width: sw, height: sh }, width, height, signal, filters.sharpen === 0)
    : await resizeCrop(source.image, sx, sy, sw, sh, width, height, signal, filters.sharpen === 0);
  if (JSON.stringify(transform) === JSON.stringify(DEFAULT_TRANSFORM)
      && JSON.stringify(filters) === JSON.stringify(DEFAULT_FILTERS)) return scaled;
  try {
    return renderCanvas(source, edit, { width, height, scaled });
  } finally {
    scaled.width = 0;
  }
}

export function exportDimensions(edit: EditState) {
  const flattened = flattenCanvasScaleToPixels(edit);
  return { width: flattened.outputWidth, height: flattened.outputHeight };
}

export async function exportEdited(source: SourceImage, edit: EditState, signal?: AbortSignal): Promise<ExportResult> {
  edit = flattenCanvasScaleToPixels(edit);
  const { width, height } = exportDimensions(edit);
  const canvas = await renderExport(source, edit, width, height, signal);
  try {
    const blob = await canvasBlob(canvas, "image/png", 1);
    if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
    return { blob, width, height, quality: 1, targetMet: true };
  } finally {
    canvas.width = 0;
  }
}

export async function estimateBytes(source: SourceImage, edit: EditState): Promise<number> {
  edit = flattenCanvasScaleToPixels(edit);
  const { width, height } = exportDimensions(edit);
  const canvas = renderCanvas(source, edit, { width, height, maxEdge: 900 });
  try {
    const blob = await canvasBlob(canvas, "image/png", 1);
    return Math.max(blob.size, Math.round(blob.size * Math.pow(width * height / (canvas.width * canvas.height), 0.86)));
  } finally {
    canvas.width = 0;
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function outputFilename(original: string, edit: EditState, index?: number): string {
  const ext = "png";
  const base = original.replace(/\.[^.]+$/, "") || "image";
  if (edit.output.filenameMode === "original") return `${base}.${ext}`;
  if (edit.output.filenameMode === "sequence") return `IMG_${String((index ?? 0) + 1).padStart(3, "0")}_${edit.output.suffix || "edited"}.${ext}`;
  return `${base}_${edit.output.suffix || "edited"}.${ext}`;
}
