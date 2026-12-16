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
  textDetail?: boolean;
  retainPixels?: boolean;
  crop: Crop;
  outputWidth: number;
  outputHeight: number;
  lockAspect: boolean;
  transform: Transform;
  filters: Filters;
  output: OutputSettings;
};
export type SourceImage = {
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

// Bound the luminance correction so the detail mode doesn't create
// strong halos. Apply the same shift to RGB and skip translucent edges.
export function detailShift(center: number, neighbors: number) {
  const contrast = center - neighbors / 4;
  return Math.sign(contrast) * Math.min(22, Math.max(0, Math.abs(contrast) - 3) * 0.48);
}

function applySharpen(canvas: HTMLCanvasElement, amount: number, detail = false) {
  if (amount <= 0 && !detail) return;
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
    const luma = (i: number) => (54 * s[i] + 183 * s[i+1] + 19 * s[i+2]) / 256;
    const localStart = writeTop - readTop;
    const localEnd = localStart + writeHeight;
    for (let y = Math.max(1, localStart); y < Math.min(source.height - 1, localEnd); y += 1) {
      for (let x = 1; x < width - 1; x += 1) {
        const i = (y * width + x) * 4;
        if (detail) {
          const up = i - width * 4, down = i + width * 4;
          if (Math.min(s[i+3], s[i-1], s[i+7], s[up+3], s[down+3]) < 255) continue;
          const shift = detailShift(luma(i), luma(i-4) + luma(i+4) + luma(up) + luma(down));
          for (let c = 0; c < 3; c++) d[i+c] = s[i+c] + shift;
          continue;
        }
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

// Preview stays fast with native canvas drawing. Export samples the crop
// directly from the original, never from the preview or a previous export.
async function renderExport(source: SourceImage, edit: EditState, width: number, height: number, signal?: AbortSignal) {
  const jpegBackground = edit.output.format === "image/jpeg";
  const { crop, transform, filters } = edit;
  const sx = Math.round(crop.x * source.width), sy = Math.round(crop.y * source.height);
  const sw = Math.min(source.width - sx, Math.max(1, Math.round(crop.w * source.width)));
  const sh = Math.min(source.height - sy, Math.max(1, Math.round(crop.h * source.height)));
  if (width * height > 64_000_000 || Math.max(width, height) > 32767) throw Error("Canvas size");
  // Use native drawing for 1:1, or when extreme aspect changes would
  // require more than 32 MB of cached scanlines.
  if ((sw === width && sh === height) || width * Math.ceil(6 * Math.max(1, sh / height) + 1) > 2_000_000) {
    return renderCanvas(source, edit, { width, height, jpegBackground });
  }
  const scaled = await resizeCrop(source.image, sx, sy, sw, sh, width, height, signal);
  if (edit.textDetail && filters.sharpen === 0 && (width < sw || height < sh)) {
    applySharpen(scaled, 0, true);
  }
  if (!jpegBackground && JSON.stringify(transform) === JSON.stringify(DEFAULT_TRANSFORM)
      && JSON.stringify(filters) === JSON.stringify(DEFAULT_FILTERS)) return scaled;
  try {
    return renderCanvas(source, edit, { width, height, jpegBackground, scaled });
  } finally {
    scaled.width = 0;
  }
}

export function renderCanvas(
  source: SourceImage,
  edit: EditState,
  options: { before?: boolean; maxEdge?: number; width?: number; height?: number; jpegBackground?: boolean; scaled?: HTMLCanvasElement } = {},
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
  if (options.jpegBackground) {
    ctx.fillStyle = edit.output.background;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }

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
  else if (edit.textDetail && !options.scaled && (edit.outputWidth < sw || edit.outputHeight < sh)) {
    applySharpen(canvas, 0, true);
  }
  return canvas;
}

export function canvasBlob(canvas: HTMLCanvasElement, type: "image/png" | "image/jpeg", quality: number): Promise<Blob> {
  return new Promise((resolve, reject) => canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("書き出しに失敗しました")), type, quality));
}

function normalizeExifOrientation(segment: Uint8Array): Uint8Array {
  const out = segment.slice();
  try {
    const tiff = 10;
    const little = out[tiff] === 0x49 && out[tiff + 1] === 0x49;
    const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
    const ifdOffset = view.getUint32(tiff + 4, little);
    const ifd = tiff + ifdOffset;
    const count = view.getUint16(ifd, little);
    for (let i = 0; i < count; i += 1) {
      const entry = ifd + 2 + i * 12;
      if (view.getUint16(entry, little) === 0x0112) view.setUint16(entry + 8, 1, little);
    }
  } catch { /* malformed EXIF is left untouched */ }
  return out;
}

function insertExif(jpeg: Blob, exif: Uint8Array): Promise<Blob> {
  return jpeg.arrayBuffer().then((buffer) => {
    const bytes = new Uint8Array(buffer);
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return jpeg;
    const normalized = normalizeExifOrientation(exif);
    const merged = new Uint8Array(bytes.length + normalized.length);
    merged.set(bytes.slice(0, 2), 0);
    merged.set(normalized, 2);
    merged.set(bytes.slice(2), 2 + normalized.length);
    return new Blob([merged], { type: "image/jpeg" });
  });
}

export type ExportResult = { blob: Blob; width: number; height: number; quality: number; targetMet: boolean };

// Write PNG physical pixel density without recompressing any image data.
// A reader that respects pHYs can use the requested size at 96 CSS px/in.
export async function withDensity(png: Blob, scaleX: number, scaleY: number) {
  const chunk = new Uint8Array(21);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, 9);
  view.setUint32(4, 0x70485973); // pHYs
  view.setUint32(8, Math.round(scaleX * 96 / 0.0254));
  view.setUint32(12, Math.round(scaleY * 96 / 0.0254));
  chunk[16] = 1;
  let crc = 0xffffffff;
  for (const value of chunk.subarray(4,17)) {
    crc ^= value;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  view.setUint32(17, ~crc);
  const parts: BlobPart[] = [png.slice(0, 33), chunk];
  let start = 33;
  for (let pos = start; pos + 12 <= png.size;) {
    const header = new DataView(await png.slice(pos, pos + 8).arrayBuffer());
    const type = header.getUint32(4);
    if (type === 0x49444154) break; // IDAT
    const next = pos + header.getUint32(0) + 12;
    if (type === 0x70485973) {
      parts.push(png.slice(start, pos));
      start = next;
    }
    pos = next;
  }
  parts.push(png.slice(start));
  return new Blob(parts, { type: "image/png" });
}

export function exportDimensions(source: Pick<SourceImage, "width" | "height">, edit: EditState) {
  const native = cropPixelDimensions(source.width, source.height, edit.crop);
  const reducing = edit.outputWidth <= native.width && edit.outputHeight <= native.height &&
    (edit.outputWidth < native.width || edit.outputHeight < native.height);
  const retain = reducing && !!edit.retainPixels && edit.output.format === "image/png";
  return { reducing, retain, native, width: retain ? native.width : edit.outputWidth,
    height: retain ? native.height : edit.outputHeight };
}

export async function exportEdited(source: SourceImage, edit: EditState, signal?: AbortSignal): Promise<ExportResult> {
  const isJpeg = edit.output.format === "image/jpeg";
  const plan = exportDimensions(source, edit);
  let { width, height } = plan;
  let quality = edit.output.quality;
  let blob: Blob;
  let canvas = await renderExport(source, plan.retain ? { ...edit, textDetail: false } : edit, width, height, signal);
  width = canvas.width;
  height = canvas.height;
  blob = await canvasBlob(canvas, edit.output.format, quality);
  if (plan.retain) blob = await withDensity(blob, width / edit.outputWidth, height / edit.outputHeight);
  const target = isJpeg ? edit.output.targetBytes : 0;

  if (target > 0 && blob.size > target) {
    let low = 0.25;
    let high = quality;
    let best = blob;
    let bestQuality = quality;
    for (let i = 0; i < 7; i += 1) {
      const q = (low + high) / 2;
      const candidate = await canvasBlob(canvas, "image/jpeg", q);
      if (candidate.size <= target) { best = candidate; bestQuality = q; low = q; }
      else high = q;
    }
    blob = best;
    quality = bestQuality;
    for (let pass = 0; pass < 4 && blob.size > target; pass += 1) {
      const factor = Math.max(0.55, Math.sqrt(target / blob.size) * 0.94);
      width = Math.max(64, Math.round(width * factor));
      height = Math.max(64, Math.round(height * factor));
      canvas.width = 0;
      canvas = await renderExport(source, edit, width, height, signal);
      width = canvas.width;
      height = canvas.height;
      blob = await canvasBlob(canvas, "image/jpeg", 0.55);
      quality = 0.55;
    }
  }
  canvas.width = 0;
  if (isJpeg && edit.output.exif === "keep" && source.exif) blob = await insertExif(blob, source.exif);
  return { blob, width, height, quality, targetMet: target === 0 || blob.size <= target };
}

export async function estimateBytes(source: SourceImage, edit: EditState): Promise<number> {
  const { width, height } = exportDimensions(source, edit);
  const canvas = renderCanvas(source, edit, { width, height, maxEdge: 900, jpegBackground: edit.output.format === "image/jpeg" });
  const blob = await canvasBlob(canvas, edit.output.format, edit.output.quality);
  const fullPixels = width * height;
  const samplePixels = canvas.width * canvas.height;
  return Math.max(blob.size, Math.round(blob.size * Math.pow(fullPixels / samplePixels, 0.86)));
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function outputFilename(original: string, edit: EditState, index?: number): string {
  const ext = edit.output.format === "image/png" ? "png" : "jpg";
  const base = original.replace(/\.[^.]+$/, "") || "image";
  if (edit.output.filenameMode === "original") return `${base}.${ext}`;
  if (edit.output.filenameMode === "sequence") return `IMG_${String((index ?? 0) + 1).padStart(3, "0")}_${edit.output.suffix || "edited"}.${ext}`;
  return `${base}_${edit.output.suffix || "edited"}.${ext}`;
}
