"use client";

import { type ChangeEvent, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  cloneEdit, createInitialEdit, DEFAULT_FILTERS, DEFAULT_TRANSFORM, detectContentCrop, dimensionsForLongEdge, EditState, estimateBytes,
  exportEdited, exportDimensions, flattenCanvasScaleToPixels, formatBytes, FULL_CROP, loadImageFile, outputFilename, renderCanvas, SourceImage,
} from "./image-utils";
import { PasteButton } from "./paste";
import { Collage } from "./collage";
import { classifyError, issueFor, type AppIssue } from "./error-utils";
import {
  batchJobId, beginOrResumeBatch, clearWorkspace, loadBatchOutputs, loadWorkspace, pauseBatch, replaceWorkspace,
  requestPersistentStorage, saveBatchOutput, saveWorkspaceEdit, storageEstimate,
} from "./persistence";
import { APP_VERSION, applyWaitingUpdate, checkForUpdate, rollbackToPreviousVersion, type ReleaseInfo } from "./update-manager";

type Tool = "crop" | "resize" | "brightness" | "effects" | "transform" | null;
type CropRatio = "free" | "original" | "1:1" | "4:3" | "3:2" | "16:9" | "9:16";
type Preset = { name: string; longEdge: number; filters: EditState["filters"]; transform: EditState["transform"]; output: EditState["output"] };
type Toast = { text: string; tone?: "ok" | "warn" } | null;
type SaveStatus = "checking" | "saved" | "saving" | "error";
type UpdateStatus = "idle" | "checking" | "current" | "available" | "applying" | "error";
type PreparedShare = { key: string; file: File; blob: Blob; targetMet: boolean; edit: EditState };

const RESOLUTIONS = [
  ["オリジナル", 0], ["QUXGA", 3200], ["QXGA", 2048], ["UXGA", 1600], ["推奨", 1200],
  ["XGA", 1024], ["SVGA", 800], ["747px", 747], ["693px", 693], ["VGA", 640],
  ["533px", 533], ["427px", 427], ["QVGA", 320], ["240px", 240], ["160px", 160],
] as const;
const RATIO_VALUES: Record<CropRatio, number | null> = { free: null, original: 0, "1:1": 1, "4:3": 4 / 3, "3:2": 3 / 2, "16:9": 16 / 9, "9:16": 9 / 16 };
const RECENT_KEY = "snapcanvas-recent-v1";
const PRESETS_KEY = "snapcanvas-presets-v1";
const COPIED_KEY = "snapcanvas-copied-settings-v1";
const IMAGE_EXTENSIONS = [".jpg", ".jpeg", ".png", ".gif", ".webp", ".bmp", ".avif", ".heic", ".heif", ".tiff", ".tif", ".svg", ".jfif", ".svgz"];

// Rich paste targets can use the requested display width. Keep the PNG
// representation in the same clipboard item for image-only paste targets.
function imageMarkup(png: Blob, width: number) {
  return new Promise<Blob>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(new Blob([
      `<img src="${reader.result}" width="${width}" style="width:${width}px;max-width:100%;height:auto">`
    ], { type: "text/html" }));
    reader.readAsDataURL(png);
  });
}

function qualityName(quality: number) {
  if (quality >= 0.88) return "高画質";
  if (quality >= 0.68) return "標準";
  return "軽量";
}

function isFullCrop(crop: EditState["crop"]) {
  return crop.x === 0 && crop.y === 0 && crop.w === 1 && crop.h === 1;
}

function sameCrop(left: EditState["crop"], right: EditState["crop"]) {
  return Math.abs(left.x - right.x) < 0.0001
    && Math.abs(left.y - right.y) < 0.0001
    && Math.abs(left.w - right.w) < 0.0001
    && Math.abs(left.h - right.h) < 0.0001;
}

function shareCacheKey(source: SourceImage, edit: EditState) {
  return `${source.url}:${JSON.stringify(edit)}`;
}

function isLikelyImage(file: File) {
  if (file.type.startsWith("image/")) return true;
  const name = file.name.toLowerCase();
  return IMAGE_EXTENSIONS.some((suffix) => name.endsWith(suffix));
}

function createSourceInitialEdit(source: SourceImage, recent: Partial<EditState["output"]>) {
  const crop = detectContentCrop(source);
  return createInitialEdit(source.width, source.height, recent, crop);
}

function applyAutomaticCrop(source: SourceImage, edit: EditState, intrinsicSize = false): EditState {
  const flattened = flattenCanvasScaleToPixels(edit);
  if (edit.preserveEdges) return flattened;
  const detected = detectContentCrop(source);
  if (isFullCrop(detected)) return flattened;
  const left = Math.max(flattened.crop.x, detected.x);
  const top = Math.max(flattened.crop.y, detected.y);
  const right = Math.min(flattened.crop.x + flattened.crop.w, detected.x + detected.w);
  const bottom = Math.min(flattened.crop.y + flattened.crop.h, detected.y + detected.h);
  const crop = right > left && bottom > top
    ? { x: left, y: top, w: right - left, h: bottom - top }
    : detected;
  if (sameCrop(crop, flattened.crop)) return flattened;
  const aspect = (source.width * crop.w) / (source.height * crop.h);
  const dimensions = intrinsicSize
    ? { width: Math.max(1, Math.round(source.width * crop.w)), height: Math.max(1, Math.round(source.height * crop.h)) }
    : dimensionsForLongEdge(Math.max(flattened.outputWidth, flattened.outputHeight), aspect);
  return { ...flattened, crop, outputWidth: dimensions.width, outputHeight: dimensions.height };
}

function resolutionOutputEdit(source: SourceImage, base: EditState, longEdge: number) {
  const prepared = applyAutomaticCrop(source, base);
  const detectedCrop = prepared.crop;
  const aspect = (source.width * detectedCrop.w) / (source.height * detectedCrop.h);
  const dims = longEdge === 0
    ? { width: Math.max(1, Math.round(source.width * detectedCrop.w)), height: Math.max(1, Math.round(source.height * detectedCrop.h)) }
    : dimensionsForLongEdge(longEdge, aspect);
  return { ...prepared, crop: { ...detectedCrop }, outputWidth: dims.width, outputHeight: dims.height, transform: { ...DEFAULT_TRANSFORM } };
}

export default function Home() {
  const [source, setSource] = useState<SourceImage | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [edit, setEdit] = useState<EditState | null>(null);
  const [history, setHistory] = useState<EditState[]>([]);
  const [future, setFuture] = useState<EditState[]>([]);
  const [tool, setTool] = useState<Tool>(null);
  const [cropRatio, setCropRatio] = useState<CropRatio>("free");
  const [draftCrop, setDraftCrop] = useState({ ...FULL_CROP });
  const [comparing, setComparing] = useState(false);
  const [saveOpen, setSaveOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [estimate, setEstimate] = useState(0);
  const [estimating, setEstimating] = useState(false);
  const [toast, setToast] = useState<Toast>(null);
  const [busy, setBusy] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{ current: number; total: number; started: number } | null>(null);
  const [presets, setPresets] = useState<Preset[]>([]);
  const [presetName, setPresetName] = useState("");
  const [customTarget, setCustomTarget] = useState(750);
  const [resolutionPreview, setResolutionPreview] = useState<number | null>(null);
  const [previewAspect, setPreviewAspect] = useState(1);
  const [hydrated, setHydrated] = useState(false);
  const [hasSavedWorkspace, setHasSavedWorkspace] = useState(false);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>("checking");
  const [issue, setIssue] = useState<AppIssue | null>(null);
  const [storageInfo, setStorageInfo] = useState<{ usage: number; quota: number; persisted: boolean } | null>(null);
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus>("idle");
  const [releaseInfo, setReleaseInfo] = useState<ReleaseInfo | null>(null);
  const [rollbackAvailable, setRollbackAvailable] = useState(false);

  const [collage, setCollage] = useState<SourceImage[] | null>(null);
  const collageInput = useRef<HTMLInputElement>(null);
  const photoInput = useRef<HTMLInputElement>(null);
  const multiPhotoInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const canvasWrapRef = useRef<HTMLDivElement>(null);
  const editRef = useRef<EditState | null>(null);
  const sourceRef = useRef<SourceImage | null>(null);
  const transientRef = useRef<EditState | null>(null);
  const longPressRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelBatchRef = useRef(false);
  const operationRef = useRef(false);
  const revisionRef = useRef(0);
  const lastSavedEditRef = useRef<EditState | null>(null);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const autosaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const saveGenerationRef = useRef(0);
  const autosaveBlockedRef = useRef(false);
  const preparedShareRef = useRef<PreparedShare | null>(null);
  const gestureRef = useRef<{
    baseline: EditState | null;
    points: Map<number, { x: number; y: number }>;
    last: { x: number; y: number } | null;
    initialDistance: number;
    initialTransform: EditState["transform"] | null;
    moved: boolean;
  }>({ baseline: null, points: new Map(), last: null, initialDistance: 0, initialTransform: null, moved: false });
  const cropDragRef = useRef<{ kind: string; x: number; y: number; start: typeof draftCrop; bounds: DOMRect } | null>(null);

  useEffect(() => { editRef.current = edit; }, [edit]);
  useEffect(() => { sourceRef.current = source; }, [source]);
  useEffect(() => {
    try { setPresets(JSON.parse(localStorage.getItem(PRESETS_KEY) || "[]")); } catch { setPresets([]); }
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("./sw.js", { scope: "./" }).then((registration) => {
        return registration.update();
      }).catch(() => undefined);
    }
  }, []);

  const showToast = useCallback((text: string, tone: "ok" | "warn" = "ok") => {
    setToast({ text, tone });
    window.setTimeout(() => setToast(null), 2600);
  }, []);

  const refreshStorageInfo = useCallback(() => {
    void storageEstimate().then(setStorageInfo).catch(() => setStorageInfo(null));
  }, []);

  const restoreSavedWorkspace = useCallback(async (announce = false) => {
    if (operationRef.current) return;
    operationRef.current = true;
    setBusy(true);
    try {
      const snapshot = await loadWorkspace();
      if (!snapshot) {
        setHasSavedWorkspace(false);
        setSaveStatus("saved");
        return;
      }
      const loaded = await loadImageFile(snapshot.files[0]);
      const restoredEdit = applyAutomaticCrop(
        loaded,
        snapshot.edit,
        snapshot.edit.outputWidth === loaded.width && snapshot.edit.outputHeight === loaded.height,
      );
      const removedOuterMargin = restoredEdit !== snapshot.edit;
      if (sourceRef.current) URL.revokeObjectURL(sourceRef.current.url);
      revisionRef.current = snapshot.revision;
      lastSavedEditRef.current = cloneEdit(snapshot.edit);
      setResolutionPreview(null);
      setSource(loaded);
      setFiles(snapshot.files);
      setEdit(restoredEdit);
      setCropRatio((["free", "original", "1:1", "4:3", "3:2", "16:9", "9:16"] as string[]).includes(snapshot.cropRatio) ? snapshot.cropRatio as CropRatio : "free");
      setDraftCrop({ ...restoredEdit.crop });
      setHistory([]); setFuture([]); setTool(null); setSaveOpen(false);
      setHasSavedWorkspace(true);
      setSaveStatus("saved");
      autosaveBlockedRef.current = false;
      setIssue(null);
      if (removedOuterMargin) showToast("保存済み画像の外周背景を自動で取り除きました");
      else if (announce) showToast("最後の自動保存地点から再開しました");
      void requestPersistentStorage().then(refreshStorageInfo);
    } catch (error) {
      setSaveStatus("error");
      setIssue(classifyError(error, "database"));
    } finally {
      operationRef.current = false;
      setBusy(false);
      setHydrated(true);
    }
  }, [refreshStorageInfo, showToast]);

  useEffect(() => {
    void restoreSavedWorkspace(true);
    return () => {
      if (autosaveTimerRef.current) clearTimeout(autosaveTimerRef.current);
      if (sourceRef.current) URL.revokeObjectURL(sourceRef.current.url);
    };
  }, [restoreSavedWorkspace]);

  const queueAutosave = useCallback((snapshot: EditState, ratio: CropRatio): Promise<void> => {
    const generation = ++saveGenerationRef.current;
    setSaveStatus("saving");
    const task = saveQueueRef.current.catch(() => undefined).then(async () => {
      const nextRevision = await saveWorkspaceEdit(snapshot, ratio, revisionRef.current);
      revisionRef.current = nextRevision;
      lastSavedEditRef.current = cloneEdit(snapshot);
      if (generation === saveGenerationRef.current) {
        autosaveBlockedRef.current = false;
        setSaveStatus("saved");
        setIssue((current) => current?.code === "conflict" || current?.code === "storage-full" ? null : current);
      }
    }).catch((error) => {
      if (generation === saveGenerationRef.current) {
        autosaveBlockedRef.current = true;
        setSaveStatus("error");
        setIssue(classifyError(error, "database"));
        const persisted = lastSavedEditRef.current;
        if (persisted && editRef.current && JSON.stringify(editRef.current) === JSON.stringify(snapshot)) setEdit(cloneEdit(persisted));
      }
      throw error;
    });
    saveQueueRef.current = task.catch(() => undefined);
    return task;
  }, []);

  const openFiles = useCallback(async (selected: File[], pasted = false) => {
    const images = selected.filter(isLikelyImage);
    if (!images.length) {
      const names = selected.length ? `「${selected.map((file) => file.name).join("」「")}」` : "選択したファイル";
      setIssue(issueFor("unsupported", `${names}の形式または読込可能性を確認してください`));
      return;
    }
    if (operationRef.current) return;
    operationRef.current = true;
    setBusy(true);
    let loaded: SourceImage | null = null;
    try {
      loaded = await loadImageFile(images[0]);
      let recent: Partial<EditState["output"]> = {};
      try { recent = JSON.parse(localStorage.getItem(RECENT_KEY) || "{}").output || {}; } catch { /* defaults */ }
      const initial = pasted
        ? { ...createInitialEdit(loaded.width, loaded.height, { ...recent, format: "image/png", targetBytes: 0 }), preserveEdges: true }
        : createSourceInitialEdit(loaded, recent);
      await saveQueueRef.current;
      const stored = await replaceWorkspace(images, initial, "free");
      if (sourceRef.current) URL.revokeObjectURL(sourceRef.current.url);
      revisionRef.current = stored.revision;
      lastSavedEditRef.current = cloneEdit(initial);
      setResolutionPreview(null);
      setSource(loaded);
      setFiles(stored.files);
      setCropRatio("free");
      setCollage(null);
      setEdit(initial);
      setHistory([]);
      setFuture([]);
      setDraftCrop({ ...FULL_CROP });
      setTool(null);
      setSaveOpen(false);
      setHasSavedWorkspace(true);
      setSaveStatus("saved");
      autosaveBlockedRef.current = false;
      setIssue(null);
      if (!isFullCrop(initial.crop)) showToast("外周背景を取り除き、画像だけを表示しました");
      if (stored.skippedDuplicates) showToast(`同じ画像 ${stored.skippedDuplicates}件を重複として除外しました`);
      void requestPersistentStorage().then(refreshStorageInfo);
    } catch (error) {
      if (loaded) URL.revokeObjectURL(loaded.url);
      setIssue(classifyError(error));
      showToast("画像を開けませんでした。復旧方法を確認してください", "warn");
    } finally { operationRef.current = false; setBusy(false); }
  }, [refreshStorageInfo, showToast]);

  const pasteImage = useCallback((file: File) => { void openFiles([file], true); }, [openFiles]);

  async function openCollage(event: ChangeEvent<HTMLInputElement>) {
    const images = Array.from(event.currentTarget.files ?? []).filter(isLikelyImage);
    event.currentTarget.value = "";
    if (images.length < 2) return setIssue(issueFor("unsupported", "並べるには画像を2枚以上選んでください"));
    setBusy(true);
    const loaded: SourceImage[] = [];
    try {
      for (const image of images) loaded.push(await loadImageFile(image));
      setIssue(null);
      setCollage(loaded);
    } catch (error) {
      loaded.forEach(image => URL.revokeObjectURL(image.url));
      setIssue(classifyError(error));
    } finally { setBusy(false); }
  }

  const onFileSelection = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(event.currentTarget.files || []);
    event.currentTarget.value = "";
    void openFiles(selected);
  }, [openFiles]);

  const applyEdit = useCallback((next: EditState | ((current: EditState) => EditState)) => {
    const current = editRef.current;
    if (!current) return;
    setHistory((items) => [...items, cloneEdit(current)].slice(-40));
    setFuture([]);
    const value = typeof next === "function" ? next(cloneEdit(current)) : next;
    setEdit(value);
  }, []);

  const beginTransient = useCallback(() => {
    if (editRef.current && !transientRef.current) transientRef.current = cloneEdit(editRef.current);
  }, []);
  const endTransient = useCallback(() => {
    if (!transientRef.current || !editRef.current) return;
    const baseline = transientRef.current;
    transientRef.current = null;
    if (JSON.stringify(baseline) !== JSON.stringify(editRef.current)) {
      setHistory((items) => [...items, baseline].slice(-40));
      setFuture([]);
    }
  }, []);

  const undo = useCallback(() => {
    const current = editRef.current;
    if (!current) return;
    setHistory((items) => {
      const previous = items.at(-1);
      if (!previous) return items;
      setFuture((redos) => [cloneEdit(current), ...redos].slice(0, 40));
      setEdit(cloneEdit(previous));
      return items.slice(0, -1);
    });
  }, []);
  const redo = useCallback(() => {
    const current = editRef.current;
    if (!current) return;
    setFuture((items) => {
      const next = items[0];
      if (!next) return items;
      setHistory((undos) => [...undos, cloneEdit(current)].slice(-40));
      setEdit(cloneEdit(next));
      return items.slice(1);
    });
  }, []);

  useEffect(() => {
    if (!source || !edit || !canvasRef.current) return;
    let cancelled = false;
    const frame = requestAnimationFrame(() => {
      const cropEditing = tool === "crop";
      const resizePreviewing = tool === "resize" && resolutionPreview !== null;
      const previewEdit = resizePreviewing ? applyAutomaticCrop(source, edit) : edit;
      const previewDimensions = resizePreviewing
        ? resolutionPreview === 0
          ? { width: Math.max(1, Math.round(source.width * previewEdit.crop.w)), height: Math.max(1, Math.round(source.height * previewEdit.crop.h)) }
          : dimensionsForLongEdge(resolutionPreview, (source.width * previewEdit.crop.w) / (source.height * previewEdit.crop.h))
        : null;
      const drawState = cropEditing
        ? { ...cloneEdit(edit), crop: { ...FULL_CROP }, outputWidth: source.width, outputHeight: source.height }
        : resizePreviewing && previewDimensions
          ? { ...cloneEdit(previewEdit), outputWidth: previewDimensions.width, outputHeight: previewDimensions.height, transform: { ...DEFAULT_TRANSFORM } }
          : edit;
      // Match Retina displays without allocating a full camera-size canvas on every gesture.
      const maxEdge = Math.min(3072, Math.max(1400, Math.ceil(Math.max(innerWidth, innerHeight) * devicePixelRatio)));
      const preview = exportDimensions(source, drawState);
      const rendered = renderCanvas(source, preview.retain && !cropEditing && !comparing
        ? { ...drawState, outputWidth: preview.width, outputHeight: preview.height, textDetail: false }
        : drawState, { before: comparing, maxEdge });
      if (cancelled || !canvasRef.current) return;
      const canvas = canvasRef.current;
      canvas.width = rendered.width;
      canvas.height = rendered.height;
      setPreviewAspect(rendered.width / rendered.height);
      canvas.getContext("2d")?.drawImage(rendered, 0, 0);
      rendered.width = 0;
    });
    return () => { cancelled = true; cancelAnimationFrame(frame); };
  }, [source, edit, comparing, resolutionPreview, tool]);

  // Use the same dimensions for preview, background share preparation and
  // the tap gesture. In particular, a preset may still be unconfirmed.
  const selectedEdit = useMemo(() => {
    if (!source || !edit) return null;
    if (tool === "crop") return {
      ...edit, crop: { ...draftCrop }, transform: { ...DEFAULT_TRANSFORM },
      outputWidth: Math.max(1, Math.round(source.width * draftCrop.w)),
      outputHeight: Math.max(1, Math.round(source.height * draftCrop.h)),
    };
    if (tool === "resize" && resolutionPreview !== null) return resolutionOutputEdit(source, edit, resolutionPreview);
    return edit;
  }, [source, edit, draftCrop, tool, resolutionPreview]);

  useEffect(() => {
    if (!source || !selectedEdit) {
      preparedShareRef.current = null;
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    const key = shareCacheKey(source, selectedEdit);
    preparedShareRef.current = null;
    const timer = window.setTimeout(() => {
      const preparedEdit = applyAutomaticCrop(source, selectedEdit);
      exportEdited(source, preparedEdit, controller.signal).then((result) => {
        if (cancelled) return;
        const filename = outputFilename(source.file.name, preparedEdit);
        preparedShareRef.current = {
          key,
          file: new File([result.blob], filename, { type: preparedEdit.output.format }),
          blob: result.blob,
          targetMet: result.targetMet,
          edit: preparedEdit,
        };
        // Replace the immediate preview with the final pixels once ready.
        if (tool !== "crop" && !comparing && selectedEdit.transform.scale === 1 && !selectedEdit.transform.x && !selectedEdit.transform.y && result.width === canvasRef.current?.width && result.height === canvasRef.current.height) {
          const preview = new Image();
          const url = URL.createObjectURL(result.blob);
          preview.onload = () => {
            URL.revokeObjectURL(url);
            if (cancelled) return;
            const context = canvasRef.current?.getContext("2d");
            context?.clearRect(0, 0, result.width, result.height);
            context?.drawImage(preview, 0, 0);
          };
          preview.onerror = () => URL.revokeObjectURL(url);
          preview.src = url;
        }
      }).catch(() => undefined);
    }, 220);
    return () => {
      cancelled = true;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [source, selectedEdit, tool, comparing]);

  useEffect(() => {
    if (!source || !selectedEdit || !saveOpen) return;
    setEstimating(true);
    const timer = window.setTimeout(() => {
      estimateBytes(source, applyAutomaticCrop(source, selectedEdit)).then(setEstimate).catch(() => setEstimate(0)).finally(() => setEstimating(false));
    }, 280);
    return () => window.clearTimeout(timer);
  }, [source, selectedEdit, saveOpen]);

  useEffect(() => {
    if (!edit) return;
    try { localStorage.setItem(RECENT_KEY, JSON.stringify({ output: edit.output, cropRatio })); } catch { /* private mode */ }
  }, [edit?.output, cropRatio]);

  useEffect(() => {
    if (!hydrated || !source || !edit || !hasSavedWorkspace || autosaveBlockedRef.current) return;
    if (autosaveTimerRef.current) clearTimeout(autosaveTimerRef.current);
    const snapshot = cloneEdit(edit);
    autosaveTimerRef.current = setTimeout(() => {
      void queueAutosave(snapshot, cropRatio).catch(() => undefined);
    }, 420);
    return () => { if (autosaveTimerRef.current) clearTimeout(autosaveTimerRef.current); };
  }, [cropRatio, edit, hasSavedWorkspace, hydrated, queueAutosave, source]);

  useEffect(() => {
    const flushWhenHidden = () => {
      if (document.visibilityState === "hidden" && editRef.current && sourceRef.current && saveStatus !== "error") {
        if (autosaveTimerRef.current) clearTimeout(autosaveTimerRef.current);
        void queueAutosave(cloneEdit(editRef.current), cropRatio).catch(() => undefined);
      }
    };
    document.addEventListener("visibilitychange", flushWhenHidden);
    return () => document.removeEventListener("visibilitychange", flushWhenHidden);
  }, [cropRatio, queueAutosave, saveStatus]);

  const resetTransform = () => applyEdit((current) => ({ ...current, transform: { ...DEFAULT_TRANSFORM } }));
  const resetAll = () => {
    if (!source || !edit) return;
    const initial = edit.preserveEdges
      ? { ...createInitialEdit(source.width, source.height, edit.output), preserveEdges: true }
      : createSourceInitialEdit(source, edit.output);
    applyEdit(initial);
    setDraftCrop({ ...initial.crop });
    setMoreOpen(false);
    showToast("読み込み直後の状態に戻しました");
  };

  const switchTool = (next: Tool) => {
    if (next === "crop" && edit) setDraftCrop({ ...edit.crop });
    setResolutionPreview(null);
    setTool((current) => current === next ? null : next);
  };

  const cancelCrop = () => {
    if (edit) setDraftCrop({ ...edit.crop });
    setTool(null);
  };

  const setResolution = (longEdge: number) => {
    if (!source || !edit) return;
    const prepared = applyAutomaticCrop(source, edit);
    const next = resolutionOutputEdit(source, edit, longEdge);
    const detectedCrop = next.crop;
    applyEdit((current) => ({
      ...current,
      crop: { ...detectedCrop },
      outputWidth: next.outputWidth,
      outputHeight: next.outputHeight,
      transform: { ...DEFAULT_TRANSFORM },
    }));
    setDraftCrop({ ...detectedCrop });
    setResolutionPreview(null);
    if (prepared !== edit && detectedCrop.w * detectedCrop.h < 0.96) showToast("外周余白を除き、実画像を端までリサイズしました");
  };

  const setCustomWidth = (width: number) => {
    if (!source) return;
    setResolutionPreview(null);
    setEdit((current) => {
      if (!current) return current;
      const prepared = applyAutomaticCrop(source, current);
      const aspect = (source.width * prepared.crop.w) / (source.height * prepared.crop.h);
      return { ...prepared, outputWidth: width, outputHeight: prepared.lockAspect ? Math.max(1, Math.round(width / aspect)) : prepared.outputHeight, transform: { ...DEFAULT_TRANSFORM } };
    });
  };

  const setCustomHeight = (height: number) => {
    if (!source) return;
    setResolutionPreview(null);
    setEdit((current) => {
      if (!current) return current;
      const prepared = applyAutomaticCrop(source, current);
      const aspect = (source.width * prepared.crop.w) / (source.height * prepared.crop.h);
      return { ...prepared, outputHeight: height, outputWidth: prepared.lockAspect ? Math.max(1, Math.round(height * aspect)) : prepared.outputWidth, transform: { ...DEFAULT_TRANSFORM } };
    });
  };

  const trimOuterMargins = () => {
    if (!source || !edit) return;
    try {
      setResolutionPreview(null);
      const crop = detectContentCrop(source);
      if (crop.x === 0 && crop.y === 0 && crop.w === 1 && crop.h === 1) {
        showToast("削除できる単色の外周余白は見つかりませんでした", "warn");
        return;
      }
      applyEdit((current) => ({
        ...current,
        crop,
        outputWidth: Math.max(1, Math.round(source.width * crop.w)),
        outputHeight: Math.max(1, Math.round(source.height * crop.h)),
        transform: { ...DEFAULT_TRANSFORM },
      }));
      setDraftCrop({ ...crop });
      showToast("白・黒の外周余白を削除しました");
    } catch (error) {
      setIssue(classifyError(error, "memory"));
    }
  };

  const setCropRatioPreset = (ratio: CropRatio) => {
    if (!source) return;
    setCropRatio(ratio);
    let value = RATIO_VALUES[ratio];
    if (value === 0) value = source.width / source.height;
    if (!value) return;
    const sourceAspect = source.width / source.height;
    let w = 0.9;
    let h = 0.9;
    if (value > sourceAspect) h = (w * sourceAspect) / value;
    else w = (h * value) / sourceAspect;
    setDraftCrop({ x: (1 - w) / 2, y: (1 - h) / 2, w, h });
  };

  const applyCrop = () => {
    if (!source) return;
    applyEdit((current) => ({
      ...current,
      crop: { ...draftCrop },
      outputWidth: Math.max(1, Math.round(source.width * draftCrop.w)),
      outputHeight: Math.max(1, Math.round(source.height * draftCrop.h)),
      transform: { ...DEFAULT_TRANSFORM },
    }));
    setTool(null);
    showToast("画像データのトリミングを反映しました");
  };

  const cropRatioValue = () => {
    if (!source) return null;
    const value = RATIO_VALUES[cropRatio];
    if (value === null) return null;
    return value === 0 ? source.width / source.height : value;
  };

  const onCropPointerDown = (kind: string, event: React.PointerEvent<HTMLElement>) => {
    const bounds = canvasWrapRef.current?.getBoundingClientRect();
    if (!bounds) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    cropDragRef.current = { kind, x: event.clientX, y: event.clientY, start: { ...draftCrop }, bounds };
  };
  const onCropPointerMove = (event: React.PointerEvent<HTMLElement>) => {
    const drag = cropDragRef.current;
    if (!drag) return;
    event.preventDefault();
    event.stopPropagation();
    const dx = (event.clientX - drag.x) / drag.bounds.width;
    const dy = (event.clientY - drag.y) / drag.bounds.height;
    if (drag.kind === "move") {
      setDraftCrop({
        ...drag.start,
        x: Math.min(1 - drag.start.w, Math.max(0, drag.start.x + dx)),
        y: Math.min(1 - drag.start.h, Math.max(0, drag.start.y + dy)),
      });
      return;
    }
    const next = { ...drag.start };
    if (drag.kind.includes("l")) { next.x = Math.min(drag.start.x + drag.start.w - 0.06, Math.max(0, drag.start.x + dx)); next.w = drag.start.w + drag.start.x - next.x; }
    if (drag.kind.includes("r")) next.w = Math.min(1 - drag.start.x, Math.max(0.06, drag.start.w + dx));
    if (drag.kind.includes("t")) { next.y = Math.min(drag.start.y + drag.start.h - 0.06, Math.max(0, drag.start.y + dy)); next.h = drag.start.h + drag.start.y - next.y; }
    if (drag.kind.includes("b")) next.h = Math.min(1 - drag.start.y, Math.max(0.06, drag.start.h + dy));

    const pixelRatio = cropRatioValue();
    if (pixelRatio && source) {
      const normalizedRatio = pixelRatio * source.height / source.width;
      const horizontal = drag.kind.includes("l") || drag.kind.includes("r");
      const vertical = drag.kind.includes("t") || drag.kind.includes("b");
      const centerX = drag.start.x + drag.start.w / 2;
      const centerY = drag.start.y + drag.start.h / 2;
      let width = next.w;
      let height = next.h;

      if (horizontal && vertical) {
        const widthChange = Math.abs(next.w - drag.start.w) / Math.max(0.001, drag.start.w);
        const heightChange = Math.abs(next.h - drag.start.h) / Math.max(0.001, drag.start.h);
        if (heightChange > widthChange) width = next.h * normalizedRatio;
        height = width / normalizedRatio;
      } else if (horizontal) {
        height = width / normalizedRatio;
      } else if (vertical) {
        width = height * normalizedRatio;
      }

      const anchorX = drag.kind.includes("l") ? drag.start.x + drag.start.w : drag.kind.includes("r") ? drag.start.x : centerX;
      const anchorY = drag.kind.includes("t") ? drag.start.y + drag.start.h : drag.kind.includes("b") ? drag.start.y : centerY;
      const maxWidth = drag.kind.includes("l") ? anchorX : drag.kind.includes("r") ? 1 - anchorX : 2 * Math.min(anchorX, 1 - anchorX);
      const maxHeight = drag.kind.includes("t") ? anchorY : drag.kind.includes("b") ? 1 - anchorY : 2 * Math.min(anchorY, 1 - anchorY);
      width = Math.max(Math.min(width, maxWidth, maxHeight * normalizedRatio), Math.min(0.06, maxWidth));
      height = width / normalizedRatio;
      if (height > maxHeight) {
        height = maxHeight;
        width = height * normalizedRatio;
      }

      next.x = drag.kind.includes("l") ? anchorX - width : drag.kind.includes("r") ? anchorX : anchorX - width / 2;
      next.y = drag.kind.includes("t") ? anchorY - height : drag.kind.includes("b") ? anchorY : anchorY - height / 2;
      next.w = width;
      next.h = height;
    }
    setDraftCrop(next);
  };

  const endCropPointer = (event: React.PointerEvent<HTMLElement>) => {
    event.preventDefault();
    event.stopPropagation();
    cropDragRef.current = null;
  };

  const gestureDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (tool === "crop" || (tool === "resize" && resolutionPreview !== null) || !editRef.current) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    const gesture = gestureRef.current;
    gesture.points.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (!gesture.baseline) gesture.baseline = cloneEdit(editRef.current);
    gesture.moved = false;
    if (gesture.points.size === 1) {
      gesture.last = { x: event.clientX, y: event.clientY };
      longPressRef.current = setTimeout(() => setComparing(true), 480);
    } else if (gesture.points.size === 2) {
      if (longPressRef.current) clearTimeout(longPressRef.current);
      const [a, b] = [...gesture.points.values()];
      gesture.initialDistance = Math.hypot(b.x - a.x, b.y - a.y);
      gesture.initialTransform = { ...editRef.current.transform };
      gesture.last = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    }
  };
  const gestureMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (tool === "crop" || (tool === "resize" && resolutionPreview !== null)) return;
    const gesture = gestureRef.current;
    if (!gesture.points.has(event.pointerId) || !editRef.current) return;
    const previousPoint = gesture.points.get(event.pointerId)!;
    gesture.points.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (Math.hypot(event.clientX - previousPoint.x, event.clientY - previousPoint.y) > 3) gesture.moved = true;
    if (gesture.moved && longPressRef.current) clearTimeout(longPressRef.current);
    const bounds = event.currentTarget.getBoundingClientRect();
    if (gesture.points.size === 1 && gesture.last) {
      const dx = (event.clientX - gesture.last.x) / bounds.width;
      const dy = (event.clientY - gesture.last.y) / bounds.height;
      gesture.last = { x: event.clientX, y: event.clientY };
      setEdit((current) => current ? ({ ...current, transform: { ...current.transform, x: current.transform.x + dx, y: current.transform.y + dy } }) : current);
    } else if (gesture.points.size >= 2 && gesture.initialTransform) {
      const [a, b] = [...gesture.points.values()];
      const distance = Math.hypot(b.x - a.x, b.y - a.y);
      const center = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      const initial = gesture.initialTransform;
      setEdit((current) => current ? ({ ...current, transform: {
        ...current.transform,
        scale: Math.max(0.05, Math.min(20, initial.scale * (distance / Math.max(1, gesture.initialDistance)))),
        rotation: initial.rotation,
        x: initial.x + (center.x - (gesture.last?.x ?? center.x)) / bounds.width,
        y: initial.y + (center.y - (gesture.last?.y ?? center.y)) / bounds.height,
      } }) : current);
    }
  };
  const gestureUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const gesture = gestureRef.current;
    gesture.points.delete(event.pointerId);
    if (longPressRef.current) clearTimeout(longPressRef.current);
    setComparing(false);
    if (gesture.points.size === 0) {
      if (gesture.moved && gesture.baseline && editRef.current && JSON.stringify(gesture.baseline) !== JSON.stringify(editRef.current)) {
        setHistory((items) => [...items, gesture.baseline!].slice(-40));
        setFuture([]);
      }
      gesture.baseline = null; gesture.last = null; gesture.initialTransform = null; gesture.moved = false;
    } else {
      const point = [...gesture.points.values()][0];
      gesture.last = point;
      gesture.initialTransform = editRef.current ? { ...editRef.current.transform } : null;
    }
  };

  const persistImmediately = useCallback(async () => {
    if (autosaveTimerRef.current) clearTimeout(autosaveTimerRef.current);
    if (sourceRef.current && editRef.current && hasSavedWorkspace && !autosaveBlockedRef.current) {
      await queueAutosave(cloneEdit(editRef.current), cropRatio);
    } else {
      await saveQueueRef.current;
    }
  }, [cropRatio, hasSavedWorkspace, queueAutosave]);

  const checkUpdates = useCallback(async () => {
    if (updateStatus === "checking" || updateStatus === "applying") return;
    setUpdateStatus("checking");
    try {
      const result = await checkForUpdate();
      setReleaseInfo(result.release);
      setRollbackAvailable(result.rollbackAvailable);
      setUpdateStatus(result.available ? "available" : "current");
      setIssue(null);
      showToast(result.available ? `v${result.release.version}を利用できます` : "最新バージョンです");
    } catch (error) {
      setUpdateStatus("error");
      setIssue(classifyError(error, "update"));
    }
  }, [showToast, updateStatus]);

  const installUpdate = useCallback(async () => {
    if (operationRef.current) return;
    operationRef.current = true;
    setUpdateStatus("applying");
    setBusy(true);
    try {
      await persistImmediately();
      await applyWaitingUpdate();
    } catch (error) {
      setUpdateStatus("error");
      setIssue(classifyError(error, "update"));
      setBusy(false);
      operationRef.current = false;
    }
  }, [persistImmediately]);

  const rollbackUpdate = useCallback(async () => {
    if (operationRef.current) return;
    operationRef.current = true;
    setBusy(true);
    try {
      await persistImmediately();
      await rollbackToPreviousVersion();
    } catch (error) {
      setIssue(classifyError(error, "cache"));
      setBusy(false);
      operationRef.current = false;
    }
  }, [persistImmediately]);

  const returnHome = useCallback(async () => {
    try { await persistImmediately(); } catch { /* issue is already shown */ }
    if (sourceRef.current) URL.revokeObjectURL(sourceRef.current.url);
    setSource(null); setEdit(null); setHistory([]); setFuture([]); setTool(null); setSaveOpen(false);
  }, [persistImmediately]);

  const eraseSavedWorkspace = useCallback(async () => {
    if (!window.confirm("自動保存した元画像・編集履歴・一括処理の途中データを端末から削除しますか？")) return;
    setBusy(true);
    try {
      await clearWorkspace();
      revisionRef.current = 0;
      lastSavedEditRef.current = null;
      autosaveBlockedRef.current = false;
      if (sourceRef.current) URL.revokeObjectURL(sourceRef.current.url);
      setSource(null); setEdit(null); setFiles([]); setHistory([]); setFuture([]);
      setHasSavedWorkspace(false); setSaveStatus("saved"); setMoreOpen(false); setIssue(null);
      refreshStorageInfo();
      showToast("端末内の作業データを削除しました");
    } catch (error) {
      setIssue(classifyError(error, "database"));
    } finally { setBusy(false); }
  }, [refreshStorageInfo, showToast]);

  const downloadBlob = (blob: Blob, filename: string) => {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url; anchor.download = filename; anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
  };

  const runExport = async (mode: "copy" | "share" | "photos", includeWidth = false) => {
    if (!source || !selectedEdit || operationRef.current) return;
    operationRef.current = true;
    setBusy(true);
    try {
      const currentKey = shareCacheKey(source, selectedEdit);
      const cached = preparedShareRef.current?.key === currentKey ? preparedShareRef.current : null;
      if (mode !== "copy" && cached && navigator.share && (!navigator.canShare || navigator.canShare({ files: [cached.file] }))) {
        const sharePromise = navigator.share({ files: [cached.file], title: cached.file.name });
        if (!cached.targetMet) showToast("指定容量を達成できませんでした", "warn");
        await sharePromise;
        showToast(mode === "photos" ? "共有画面から「画像を保存」を選べます" : "共有しました");
        return;
      }
      const preparedEdit = applyAutomaticCrop(source, selectedEdit);
      if (mode === "copy") {
        const pngEdit = { ...cloneEdit(preparedEdit), output: { ...preparedEdit.output, format: "image/png" as const, targetBytes: 0 } };
        // Safari requires clipboard.write() during the gesture, even if
        // generating the image takes longer than transient activation.
        if (!navigator.clipboard || typeof ClipboardItem === "undefined") throw new Error("このブラウザでは画像コピーを利用できません");
        const png = cached?.blob.type === "image/png" ? cached.blob : exportEdited(source, pngEdit).then(result => result.blob);
        const formats: Record<string, Blob | Promise<Blob>> = {};
        if (includeWidth) {
          formats["text/html"] = Promise.resolve(png).then(blob => imageMarkup(blob, preparedEdit.outputWidth));
        }
        formats["image/png"] = png;
        await navigator.clipboard.write([new ClipboardItem(formats)]);
        showToast(includeWidth ? "画像と表示幅をコピーしました。Ankiに貼り付けてください" : "画像をコピーしました。Goodnotesへ貼り付けできます");
        return;
      }
      const result = cached ?? await exportEdited(source, preparedEdit);
      const filename = cached?.file.name ?? outputFilename(source.file.name, preparedEdit);
      const file = cached?.file ?? new File([result.blob], filename, { type: preparedEdit.output.format });
      preparedShareRef.current = { key: currentKey, file, blob: result.blob, targetMet: result.targetMet, edit: preparedEdit };
      if (!result.targetMet) showToast("指定容量を達成できませんでした", "warn");
      if (navigator.share && (!navigator.canShare || navigator.canShare({ files: [file] }))) {
        await navigator.share({ files: [file], title: filename });
        showToast(mode === "photos" ? "共有画面から「画像を保存」を選べます" : "共有しました");
      } else {
        downloadBlob(result.blob, filename);
        showToast("この端末では写真共有を使えないため、ファイルとして保存しました", "warn");
      }
    } catch (error) {
      if (includeWidth) {
        showToast("表示幅付きコピーが使えません。保存画面から画像だけをコピーできます", "warn");
      } else if (mode !== "copy" && (error as DOMException)?.name === "NotAllowedError" && preparedShareRef.current) {
        showToast("画像の準備が完了しました。もう一度「写真へ保存」を押してください", "warn");
      } else if ((error as DOMException)?.name !== "AbortError") {
        setIssue(classifyError(error));
        showToast("書き出しに失敗しました。復旧方法を確認してください", "warn");
      }
    } finally { operationRef.current = false; setBusy(false); }
  };

  const copySettings = () => {
    if (!edit) return;
    const payload = { longEdge: Math.max(edit.outputWidth, edit.outputHeight), filters: edit.filters, transform: edit.transform, output: edit.output };
    localStorage.setItem(COPIED_KEY, JSON.stringify(payload));
    showToast("編集設定をコピーしました");
  };
  const pasteSettings = () => {
    if (!edit || !source) return;
    try {
      const payload = JSON.parse(localStorage.getItem(COPIED_KEY) || "null") as Omit<Preset, "name"> | null;
      if (!payload) throw new Error();
      const aspect = (source.width * edit.crop.w) / (source.height * edit.crop.h);
      const dims = dimensionsForLongEdge(payload.longEdge, aspect);
      applyEdit((current) => ({ ...current, outputWidth: dims.width, outputHeight: dims.height, filters: payload.filters, transform: payload.transform, output: payload.output }));
      setMoreOpen(false); showToast("編集設定を貼り付けました");
    } catch { showToast("コピー済みの設定がありません", "warn"); }
  };
  const savePreset = () => {
    if (!edit || !presetName.trim()) return;
    const next = [...presets, { name: presetName.trim(), longEdge: Math.max(edit.outputWidth, edit.outputHeight), filters: edit.filters, transform: edit.transform, output: edit.output }].slice(-10);
    setPresets(next); localStorage.setItem(PRESETS_KEY, JSON.stringify(next)); setPresetName(""); showToast("プリセットを保存しました");
  };
  const applyPreset = (preset: Preset) => {
    if (!source || !edit) return;
    const aspect = (source.width * edit.crop.w) / (source.height * edit.crop.h);
    const dims = dimensionsForLongEdge(preset.longEdge, aspect);
    applyEdit((current) => ({ ...current, outputWidth: dims.width, outputHeight: dims.height, filters: preset.filters, transform: preset.transform, output: preset.output }));
    setMoreOpen(false); showToast(`${preset.name}を適用しました`);
  };

  const runBatch = async () => {
    if (!edit || files.length < 2 || operationRef.current) return;
    operationRef.current = true;
    setBusy(true); cancelBatchRef.current = false;
    const targetLongEdge = Math.max(edit.outputWidth, edit.outputHeight);
    const batchStarted = Date.now();
    let jobId = "";
    try {
      jobId = await batchJobId(files, edit);
      const job = await beginOrResumeBatch(jobId, files.length);
      setBatchProgress({ current: job.completed, total: files.length, started: batchStarted });
      if (job.completed) showToast(`${job.completed}枚目の続きから再開します`);
      for (let index = job.completed; index < files.length; index += 1) {
        if (cancelBatchRef.current) break;
        setBatchProgress({ current: index + 1, total: files.length, started: batchStarted });
        const item = await loadImageFile(files[index]);
        try {
          const itemCrop = detectContentCrop(item);
          const dims = dimensionsForLongEdge(targetLongEdge, (item.width * itemCrop.w) / (item.height * itemCrop.h));
          const batchEdit = { ...cloneEdit(edit), crop: itemCrop, outputWidth: dims.width, outputHeight: dims.height, transform: { ...DEFAULT_TRANSFORM } };
          const result = await exportEdited(item, batchEdit);
          const output = new File([result.blob], outputFilename(files[index].name, batchEdit, index), { type: batchEdit.output.format });
          await saveBatchOutput(jobId, index, output, files.length);
        } finally {
          URL.revokeObjectURL(item.url);
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      if (cancelBatchRef.current) {
        await pauseBatch(jobId);
        const saved = await loadBatchOutputs(jobId);
        showToast(`${saved.length}枚まで保存して中断しました。次回は続きから再開できます`);
        return;
      }
      const records = await loadBatchOutputs(jobId);
      const outputs = records.map((record) => new File([record.blob], record.fileName, { type: record.type }));
      if (outputs.length && navigator.share && (!navigator.canShare || navigator.canShare({ files: outputs }))) {
        await navigator.share({ files: outputs, title: `SnapCanvas ${outputs.length}枚` });
      } else {
        for (const file of outputs) {
          downloadBlob(file, file.name);
          await new Promise((resolve) => setTimeout(resolve, 120));
        }
      }
      showToast(`${outputs.length}枚を順番どおり処理しました`);
    } catch (error) {
      if (jobId) await pauseBatch(jobId).catch(() => undefined);
      if ((error as DOMException)?.name !== "AbortError") {
        setIssue(classifyError(error));
        showToast("途中までの一括処理を保存して停止しました", "warn");
      }
    } finally { operationRef.current = false; setBusy(false); setBatchProgress(null); }
  };

  const elapsedLabel = batchProgress && batchProgress.current > 0
    ? `${Math.max(0, Math.round(((Date.now() - batchProgress.started) / batchProgress.current) * (batchProgress.total - batchProgress.current) / 1000))}秒`
    : "計算中";

  const issuePanel = issue && <section className="issue-card" role="alert"><div><small>{issue.code}</small><strong>{issue.title}</strong><p>{issue.message}</p><p className="issue-recovery">{issue.recovery}</p></div><button onClick={() => setIssue(null)}>閉じる</button></section>;

  if (collage) return <>
    <Collage images={collage} close={() => setCollage(null)}
      finish={file => openFiles([file])} fail={error => setIssue(classifyError(error))} />
    {issuePanel}
  </>;

  if (!source || !edit) {
    return (
      <main className="welcome">
        <section className="welcome-card">
          <div className="brand-mark" aria-hidden="true">S</div>
          <p className="eyebrow">完全オフライン画像編集</p>
          <h1>SnapCanvas</h1>
          <p className="welcome-copy">iPadの画像を、指だけですばやく整える。</p>
          <button className="primary-action" onClick={() => photoInput.current?.click()} disabled={busy}>
            <span>写真を1枚選ぶ</span><small>通常はこちら</small>
          </button>
          <button className="secondary-action" onClick={() => multiPhotoInput.current?.click()} disabled={busy}>複数画像を選ぶ</button>
          <button className="secondary-action collage-action" onClick={() => collageInput.current?.click()} disabled={busy}>複数画像を並べて1枚にする</button>
          <button className="secondary-action" onClick={() => fileInput.current?.click()} disabled={busy}>ファイルから1枚選ぶ</button>
          <PasteButton disabled={busy} onImage={pasteImage} />
          {hasSavedWorkspace && <button className="secondary-action resume-action" onClick={() => void restoreSavedWorkspace(true)} disabled={busy}>最後の作業を再開</button>}
          <input ref={photoInput} hidden type="file" accept="image/*" onChange={onFileSelection} />
          <input ref={multiPhotoInput} hidden type="file" accept="image/*" multiple onChange={onFileSelection} />
          <input ref={collageInput} hidden type="file" accept="image/*" multiple onChange={openCollage} />
          <input ref={fileInput} hidden type="file" accept="image/*" onChange={onFileSelection} />
          <p className="privacy-note"><span className="privacy-dot" />画像は端末の外へ送信されません</p>
          <div className="offline-badge">通信・広告・アカウントなし</div>
          <div className="welcome-system"><span>v{APP_VERSION.replace(/^v/, "")}・自動保存対応</span><button onClick={() => void checkUpdates()} disabled={updateStatus === "checking"}>{updateStatus === "checking" ? "確認中…" : "更新を確認"}</button>{updateStatus === "available" && <button className="update-now" onClick={() => void installUpdate()}>更新を適用</button>}</div>
        </section>
        {issuePanel}
        {busy && <div className="loading-overlay"><span className="spinner" />{hydrated ? "画像を準備中…" : "前回の作業を確認中…"}</div>}
      </main>
    );
  }

  const resolutionEdit = tool === "resize" ? applyAutomaticCrop(source, edit) : edit;
  const sourceCropAspect = (source.width * resolutionEdit.crop.w) / (source.height * resolutionEdit.crop.h);
  const originalCropDimensions = {
    width: Math.max(1, Math.round(source.width * resolutionEdit.crop.w)),
    height: Math.max(1, Math.round(source.height * resolutionEdit.crop.h)),
  };
  const previewResolution = resolutionPreview === null
    ? { label: "現在の設定", dimensions: { width: edit.outputWidth, height: edit.outputHeight } }
    : (() => {
      const [label, longEdge] = RESOLUTIONS.find(([, edge]) => edge === resolutionPreview) || ["現在の設定", 0];
      const dimensions = longEdge === 0
        ? originalCropDimensions
        : dimensionsForLongEdge(longEdge, sourceCropAspect);
      return { label, dimensions };
    })();
  const showingNativeResolutionPreview = tool === "resize" && resolutionPreview !== null;
  const draftCropPixels = {
    width: Math.max(1, Math.round(source.width * draftCrop.w)),
    height: Math.max(1, Math.round(source.height * draftCrop.h)),
  };
  const cropPixels = { x: Math.round(source.width * draftCrop.x), y: Math.round(source.height * draftCrop.y), ...draftCropPixels };
  const changeCropPixel = (key: keyof typeof cropPixels, value: number) => {
    const pixels = { ...cropPixels, [key]: Math.round(value) };
    const x = Math.max(0, Math.min(source.width - 1, pixels.x));
    const y = Math.max(0, Math.min(source.height - 1, pixels.y));
    setCropRatio("free");
    setDraftCrop({ x: x / source.width, y: y / source.height,
      w: Math.max(1, Math.min(source.width - x, pixels.width)) / source.width,
      h: Math.max(1, Math.min(source.height - y, pixels.height)) / source.height });
  };
  const flattened = flattenCanvasScaleToPixels(edit);
  const scaled = Math.abs(edit.transform.scale - 1) > .0001;
  const statusSize = tool === "crop"
    ? draftCropPixels
    : tool === "resize" && resolutionPreview !== null
      ? previewResolution.dimensions
      : { width: flattened.outputWidth, height: flattened.outputHeight };

  const plan = exportDimensions(source, flattenCanvasScaleToPixels(selectedEdit ?? edit));
  const qualityControls = plan.reducing && (
    <div className="quality-controls">
      <div className="segmented">
        <button aria-pressed={plan.retain} className={plan.retain ? "selected" : ""}
          onClick={() => applyEdit(current => ({ ...current, retainPixels: true,
            output: { ...current.output, format: "image/png", targetBytes: 0 } }))}>
          画質優先 PNG<small>{plan.native.width} × {plan.native.height} px</small>
        </button>
        <button aria-pressed={!plan.retain} className={!plan.retain ? "selected" : ""}
          onClick={() => applyEdit(current => ({ ...current, retainPixels: false }))}>
          指定したpxで保存<small>{statusSize.width} × {statusSize.height} px</small>
        </button>
      </div>
      {plan.retain
        ? <>
            <button className="anki-copy" onClick={() => void runExport("copy", true)} disabled={busy}>
              Anki用にコピー（表示幅 {statusSize.width} px）
            </button>
            <p>写真には元の画素数で保存します。貼り付け先が表示幅を無視する場合は「指定したpxで保存」を使ってください。</p>
          </>
        : <label><input type="checkbox" checked={!!edit.textDetail && !edit.filters.sharpen}
          onChange={event => {
            const checked = event.target.checked;
            applyEdit(current => ({ ...current, textDetail: checked, filters: { ...current.filters, sharpen: 0 } }));
          }}/>縮小時に文字・細線を強調</label>}
    </div>
  );

  return (
    <main className="editor-shell">
      <header className="topbar">
        <div className="header-navigation">
          <button className="icon-button back-button" aria-label="トップ画面へ戻る" onClick={() => void returnHome()}>‹</button>
          <button className="change-photo-button" onClick={() => photoInput.current?.click()} disabled={busy}>写真を選び直す</button>
          <PasteButton compact disabled={busy || saveOpen || moreOpen || helpOpen} onImage={pasteImage}/>
        </div>
        <div className="size-pill"><small>{plan.retain ? "表示サイズ" : "画像の実寸"}{tool === "resize" && resolutionPreview !== null ? "（仮）" : tool === "crop" ? "（枠）" : scaled ? "（拡縮後）" : ""}</small><strong>{statusSize.width.toLocaleString()} × {statusSize.height.toLocaleString()} px</strong><span className={`save-state ${saveStatus}`}>{saveStatus === "saving" ? "保存中" : saveStatus === "error" ? "未保存" : "自動保存済み"}</span></div>
        <div className="top-actions">
          <button className="icon-button" aria-label="元に戻す" disabled={!history.length} onClick={undo}>↶</button>
          <button className="icon-button" aria-label="やり直す" disabled={!future.length} onClick={redo}>↷</button>
          <button className="icon-button" aria-label="ヘルプ" onClick={() => setHelpOpen(true)}>?</button>
          <button className="icon-button more-button" aria-label="その他" onClick={() => { setMoreOpen(true); refreshStorageInfo(); }}>•••</button>
          <button className="done-button" onClick={() => void runExport("photos")}>写真へ保存</button>
        </div>
      </header>
      <input ref={photoInput} hidden type="file" accept="image/*" onChange={onFileSelection} />

      <section className={`workspace ${tool ? "panel-visible" : ""}`}>
        <div className="stage">
          <div ref={canvasWrapRef} className={`canvas-wrap ${showingNativeResolutionPreview ? "resolution-native" : ""}`} style={{ aspectRatio: String(previewAspect), "--canvas-ratio": String(previewAspect), "--resolution-preview-width": `${previewResolution.dimensions.width}px` } as CSSProperties}>
            <canvas
              ref={canvasRef}
              aria-label="画像編集キャンバス"
              onPointerDown={gestureDown}
              onPointerMove={gestureMove}
              onPointerUp={gestureUp}
              onPointerCancel={gestureUp}
              onDoubleClick={resetTransform}
            />
            {tool === "crop" && (
              <div className="crop-layer" aria-label="トリミング範囲">
                <div className="crop-shade top" style={{ height: `${draftCrop.y * 100}%` }} />
                <div className="crop-shade bottom" style={{ top: `${(draftCrop.y + draftCrop.h) * 100}%` }} />
                <div className="crop-shade left" style={{ top: `${draftCrop.y * 100}%`, width: `${draftCrop.x * 100}%`, height: `${draftCrop.h * 100}%` }} />
                <div className="crop-shade right" style={{ top: `${draftCrop.y * 100}%`, left: `${(draftCrop.x + draftCrop.w) * 100}%`, height: `${draftCrop.h * 100}%` }} />
                <div className="crop-box" style={{ left: `${draftCrop.x * 100}%`, top: `${draftCrop.y * 100}%`, width: `${draftCrop.w * 100}%`, height: `${draftCrop.h * 100}%` }}>
                  <span className="third v1" /><span className="third v2" /><span className="third h1" /><span className="third h2" />
                  <button className="crop-move" aria-label="トリミング範囲を移動" onPointerDown={(event) => onCropPointerDown("move", event)} onPointerMove={onCropPointerMove} onPointerUp={endCropPointer} onPointerCancel={endCropPointer} />
                  {["tl", "tr", "bl", "br", "t", "b", "l", "r"].map((kind) => <button key={kind} className={`crop-handle ${kind}`} aria-label={`${kind}ハンドル`} onPointerDown={(event) => onCropPointerDown(kind, event)} onPointerMove={onCropPointerMove} onPointerUp={endCropPointer} onPointerCancel={endCropPointer} />)}
                </div>
              </div>
            )}
          </div>
          <div className="stage-status">
            {tool === "crop" ? <span className="crop-size-status">{draftCropPixels.width.toLocaleString()} × {draftCropPixels.height.toLocaleString()} px</span> : tool === "resize" && resolutionPreview !== null ? <span className="resolution-stage-status">{plan.retain ? "保存" : "仮表示"} · {plan.width.toLocaleString()} × {plan.height.toLocaleString()} px</span> : comparing ? <span className="compare-pill">BEFORE・元画像</span> : <span>出力 {plan.width.toLocaleString()} × {plan.height.toLocaleString()} px{scaled && `・倍率 ${Math.round(edit.transform.scale * 100)}%`}</span>}
          </div>
          {files.length > 1 && <button className="batch-chip" onClick={() => setSaveOpen(true)}>{files.length}枚を選択中</button>}
        </div>

        {tool && <aside className="tool-panel">
          <div className="panel-heading">
            <div><small>{tool === "resize" ? "画像そのものを再サンプリング" : tool === "crop" ? "画像データを実際に切り取り" : "非破壊でリアルタイム反映"}</small><h2>{{ crop: "トリミング", resize: "解像度", brightness: "明るさ", effects: "エフェクト", transform: "変形" }[tool]}</h2></div>
            <button className="close-panel" aria-label={tool === "crop" ? "トリミングをキャンセル" : "パネルを閉じる"} onClick={() => tool === "crop" ? cancelCrop() : setTool(null)}>×</button>
          </div>

          {tool === "crop" && <>
            <p className="crop-instruction"><strong>枠の中をドラッグして移動</strong><span>四隅や辺を動かして、残したい部分を囲みます</span></p>
            <div className="scroll-row ratio-row">
              {(["free", "original", "1:1", "4:3", "3:2", "16:9", "9:16"] as CropRatio[]).map((ratio) => <button key={ratio} className={cropRatio === ratio ? "selected" : ""} onClick={() => setCropRatioPreset(ratio)}>{ratio === "free" ? "自由" : ratio === "original" ? "元画像" : ratio}</button>)}
            </div>
            <div className="crop-pixel-controls" aria-label="ピクセル単位のトリミング調整">
              <small>数値で1pxずつ調整（枠のドラッグと併用できます）</small>
              {([["x","X"],["y","Y"],["width","幅"],["height","高さ"]] as const).map(([key,label]) =>
                <label key={key}>{label}<input type="number" inputMode="numeric" step="1" value={cropPixels[key]}
                  onFocus={event => event.target.select()} onChange={event => changeCropPixel(key, Number(event.target.value))}/><span>px</span></label>)}
            </div>
            <div className="crop-live-size"><span>切り取り後</span><strong>{draftCropPixels.width.toLocaleString()} × {draftCropPixels.height.toLocaleString()} px</strong></div>
            <div className="panel-actions crop-actions">
              <button onClick={cancelCrop}>キャンセル</button>
              <button onClick={() => setDraftCrop({ ...FULL_CROP })}>リセット</button>
              <button className="accent" onClick={applyCrop}>完了</button>
            </div>
          </>}

          {tool === "resize" && <>
            <div className="trim-controls"><div className="trim-always-on"><span aria-hidden="true">✓</span><span><strong>元画像から高画質で変換</strong><small>{edit.preserveEdges ? "貼り付けた画像の余白も保持します" : "外周の余白は読み込み時に検出します"}</small></span></div><button onClick={trimOuterMargins}>背景を再検出</button></div>
            {qualityControls}
            <div className="resolution-list" aria-label="解像度一覧">
              {RESOLUTIONS.map(([label, edge]) => {
                const dims = edge === 0 ? originalCropDimensions : dimensionsForLongEdge(edge, sourceCropAspect);
                const active = edit.outputWidth === dims.width && edit.outputHeight === dims.height;
                const previewing = resolutionPreview === edge;
                return <button key={label} className={previewing ? "selected" : active ? "current" : ""} onClick={() => setResolutionPreview(edge)}><span><strong>{label}</strong><small>{edge === 0 ? "元画像の解像度" : `長辺 ${edge.toLocaleString()}px`}</small></span><b>{dims.width.toLocaleString()} × {dims.height.toLocaleString()} px</b>{active && !previewing && <em>現在</em>}</button>;
              })}
            </div>
            {resolutionPreview !== null && <button className="resolution-apply" onClick={() => setResolution(resolutionPreview)}>このサイズを使う</button>}
            <div className="custom-size">
              <label>幅<input inputMode="numeric" type="number" value={edit.outputWidth} onFocus={beginTransient} onBlur={endTransient} onChange={(event) => setCustomWidth(Math.max(1, Math.round(Number(event.target.value))))} /><span>px</span></label>
              <button className={edit.lockAspect ? "lock active" : "lock"} onClick={() => applyEdit((current) => ({ ...current, lockAspect: !current.lockAspect }))}>{edit.lockAspect ? "比率固定" : "比率なし"}</button>
              <label>高さ<input inputMode="numeric" type="number" value={edit.outputHeight} onFocus={beginTransient} onBlur={endTransient} onChange={(event) => setCustomHeight(Math.max(1, Math.round(Number(event.target.value))))} /><span>px</span></label>
            </div>
            <div className="quick-values"><button onClick={() => setResolution(Math.round(Math.max(source.width, source.height) * .5))}>50%</button><button onClick={() => setResolution(Math.round(Math.max(source.width, source.height) * .75))}>75%</button><button onClick={() => setResolution(Math.min(source.width, source.height))}>短辺基準</button><button onClick={() => setResolution(Math.max(source.width, source.height))}>長辺基準</button></div>
            <p className="panel-note">何度サイズを変えても元画像から書き出します。縮小すると細部が減ります。圧縮による劣化を避けるにはPNGを選んでください。</p>
          </>}

          {tool === "brightness" && <>
            <div className="slider-block hero-slider"><div><span>明るさ</span><strong>{edit.filters.brightness}%</strong></div><input type="range" min="20" max="200" value={edit.filters.brightness} onPointerDown={beginTransient} onPointerUp={endTransient} onChange={(event) => setEdit((current) => current ? { ...current, filters: { ...current.filters, brightness: Number(event.target.value) } } : current)} /></div>
            <div className="panel-actions"><button onClick={() => applyEdit((current) => ({ ...current, filters: { ...current.filters, brightness: 100 } }))}>明るさをリセット</button></div>
          </>}

          {tool === "effects" && <>
            <div className="effect-grid">
              {[
                ["なし", "◎", { ...DEFAULT_FILTERS, brightness: edit.filters.brightness }],
                ["グレー", "◑", { ...edit.filters, grayscale: 100, invert: false }],
                ["高コントラスト", "◐", { ...edit.filters, contrast: 135 }],
                ["シャープ", "✦", { ...edit.filters, sharpen: 55 }],
                ["明るく", "☀", { ...edit.filters, brightness: 118 }],
                ["白黒反転", "◒", { ...edit.filters, invert: true }],
              ].map(([label, icon, filters]) => <button key={label as string} onClick={() => applyEdit((current) => ({ ...current, filters: filters as EditState["filters"] }))}><span>{icon as string}</span><small>{label as string}</small></button>)}
            </div>
            {[['コントラスト','contrast',50,180],['彩度','saturation',0,200],['シャープ','sharpen',0,100]].map(([label,key,min,max]) => <div className="slider-block compact" key={key as string}><div><span>{label as string}</span><strong>{edit.filters[key as keyof EditState["filters"]] as number}%</strong></div><input type="range" min={min as number} max={max as number} value={edit.filters[key as keyof EditState["filters"]] as number} onPointerDown={beginTransient} onPointerUp={endTransient} onChange={(event) => setEdit((current) => current ? { ...current, filters: { ...current.filters, [key as string]: Number(event.target.value) } } : current)} /></div>)}
          </>}

          {tool === "transform" && <>
            <div className="transform-actions">
              <button onClick={() => applyEdit((current) => ({ ...current, transform: { ...current.transform, rotation: current.transform.rotation - 90 } }))}><span>↶</span>左90°</button>
              <button onClick={() => applyEdit((current) => ({ ...current, transform: { ...current.transform, rotation: current.transform.rotation + 90 } }))}><span>↷</span>右90°</button>
              <button onClick={() => applyEdit((current) => ({ ...current, transform: { ...current.transform, flipX: !current.transform.flipX } }))}><span>↔</span>左右反転</button>
              <button onClick={() => applyEdit((current) => ({ ...current, transform: { ...current.transform, flipY: !current.transform.flipY } }))}><span>↕</span>上下反転</button>
            </div>
            <div className="slider-block"><div><span>傾き補正</span><strong>{edit.transform.straighten.toFixed(1)}°</strong></div><input type="range" min="-10" max="10" step="0.1" value={edit.transform.straighten} onPointerDown={beginTransient} onPointerUp={endTransient} onChange={(event) => setEdit((current) => current ? { ...current, transform: { ...current.transform, straighten: Number(event.target.value) } } : current)} /></div>
            <div className="panel-actions"><button onClick={resetTransform}>変形だけリセット</button></div>
            <p className="panel-note">1本指で移動、2本指で拡大・縮小できます。2本指では回転しません。保存時は画像の縮小率を実寸pxへ変換するため、外側の透明・白・黒い余白は残りません。</p>
          </>}
        </aside>}
      </section>

      <nav className="tool-dock" aria-label="編集ツール">
        {[
          ["crop", "⌗", "トリミング"], ["resize", "↔", "解像度"], ["brightness", "☀", "明るさ"],
          ["effects", "◐", "エフェクト"], ["transform", "◇", "変形"], ["save", "⇧", "保存"],
        ].map(([key, icon, label]) => <button key={key} className={tool === key ? "active" : ""} onClick={() => key === "save" ? setSaveOpen(true) : switchTool(key as Tool)}><span>{icon}</span><small>{label}</small></button>)}
      </nav>

      {saveOpen && <div className="modal-backdrop" onPointerDown={(event) => { if (event.target === event.currentTarget) setSaveOpen(false); }}>
        <section className="save-sheet" role="dialog" aria-modal="true" aria-label="保存前の確認">
          <div className="sheet-grabber" />
          <header><div><small>保存前の確認</small><h2>この内容で書き出します</h2></div><button onClick={() => setSaveOpen(false)}>×</button></header>
          <div className="output-summary"><div><small>出力サイズ</small><strong>{plan.width.toLocaleString()} × {plan.height.toLocaleString()} px</strong></div><div><small>推定容量</small><strong>{estimating ? "計算中…" : `約 ${formatBytes(estimate)}`}</strong></div></div>
          {qualityControls}
          <div className="save-grid">
            <fieldset><legend>形式</legend><div className="segmented"><button className={edit.output.format === "image/png" ? "selected" : ""} onClick={() => applyEdit((current) => ({ ...current, output: { ...current.output, format: "image/png", targetBytes: 0 } }))}>PNG<small>可逆・透明対応</small></button><button className={edit.output.format === "image/jpeg" ? "selected" : ""} onClick={() => applyEdit((current) => ({ ...current, retainPixels: false, output: { ...current.output, format: "image/jpeg" } }))}>JPEG<small>容量を軽く</small></button></div></fieldset>
            <fieldset className={edit.output.format === "image/png" ? "disabled-group" : ""}><legend>JPEG画質・{qualityName(edit.output.quality)}</legend><input type="range" min="30" max="100" value={Math.round(edit.output.quality * 100)} disabled={edit.output.format === "image/png"} onPointerDown={beginTransient} onPointerUp={endTransient} onChange={(event) => setEdit((current) => current ? { ...current, output: { ...current.output, quality: Number(event.target.value) / 100 } } : current)} /><div className="range-labels"><span>軽量</span><strong>{Math.round(edit.output.quality * 100)}%</strong><span>高画質</span></div></fieldset>
            <fieldset><legend>目標ファイル容量</legend><select value={[0,102400,512000,1048576,2097152].includes(edit.output.targetBytes) ? edit.output.targetBytes : -1} disabled={edit.output.format === "image/png"} onChange={(event) => { const value = Number(event.target.value); if (value === -1) { setEdit((current) => current ? { ...current, output: { ...current.output, targetBytes: customTarget * 1024 } } : current); } else applyEdit((current) => ({ ...current, output: { ...current.output, targetBytes: value } })); }}><option value="0">制限なし</option><option value="102400">100KB以下</option><option value="512000">500KB以下</option><option value="1048576">1MB以下</option><option value="2097152">2MB以下</option><option value="-1">カスタム</option></select>{edit.output.format === "image/jpeg" && ![0,102400,512000,1048576,2097152].includes(edit.output.targetBytes) && <label className="inline-input"><input type="number" inputMode="numeric" value={customTarget} onChange={(event) => { const value = Number(event.target.value); setCustomTarget(value); setEdit((current) => current ? { ...current, output: { ...current.output, targetBytes: value * 1024 } } : current); }} />KB以下</label>}<small>JPEGは画質を優先し、必要な場合だけ寸法も縮小します。</small></fieldset>
            <fieldset><legend>EXIF</legend><div className="segmented"><button className={edit.output.exif === "remove" ? "selected" : ""} onClick={() => applyEdit((current) => ({ ...current, output: { ...current.output, exif: "remove" } }))}>削除<small>位置情報も除去</small></button><button className={edit.output.exif === "keep" ? "selected" : ""} disabled={!source.exif || edit.output.format !== "image/jpeg"} onClick={() => applyEdit((current) => ({ ...current, output: { ...current.output, exif: "keep" } }))}>保持<small>{source.exif ? "JPEGのみ" : "情報なし"}</small></button></div></fieldset>
            {edit.output.format === "image/jpeg" && <fieldset><legend>透明部分の背景</legend><div className="color-options"><button className={edit.output.background === "#ffffff" ? "selected white" : "white"} onClick={() => applyEdit((current) => ({ ...current, output: { ...current.output, background: "#ffffff" } }))}>白</button><button className={edit.output.background === "#000000" ? "selected black" : "black"} onClick={() => applyEdit((current) => ({ ...current, output: { ...current.output, background: "#000000" } }))}>黒</button></div><small>JPEGは透明を保持できません。</small></fieldset>}
            <fieldset><legend>ファイル名</legend><div className="filename-row"><select value={edit.output.filenameMode} onChange={(event) => applyEdit((current) => ({ ...current, output: { ...current.output, filenameMode: event.target.value as EditState["output"]["filenameMode"] } }))}><option value="original">元ファイル名</option><option value="suffix">接尾辞を追加</option><option value="sequence">連番を付与</option></select><input aria-label="接尾辞" value={edit.output.suffix} onChange={(event) => setEdit((current) => current ? { ...current, output: { ...current.output, suffix: event.target.value } } : current)} /></div><small className="filename-preview">{outputFilename(source.file.name, edit)}</small></fieldset>
          </div>
          {!source.exif && edit.output.exif === "keep" && <p className="warning-box">元画像に保持できるEXIF情報がありません。</p>}
          <div className="export-actions"><button className="copy-button" onClick={() => void runExport("photos")}><span>⇩</span><div><strong>写真へ保存</strong><small>{plan.width} × {plan.height} px で共有</small></div></button><div className="export-secondary"><button onClick={() => void runExport("copy")}>Goodnotes用にコピー</button><button onClick={() => void runExport("share")}>ほかのアプリへ</button></div></div>
          <p className="photo-permission-note">「写真へ保存」はダウンロード画面を開きません。Appleの共有画面が出たら「画像を保存」を選んでください。Webアプリからこの最後の確認だけは省略できません。</p>
          {files.length > 1 && <div className="batch-box"><div><strong>{files.length}枚を同じ設定で一括処理</strong><small>1枚ずつ処理して順番を維持します</small></div><button onClick={() => void runBatch()}>一括書き出し</button></div>}
        </section>
      </div>}

      {moreOpen && <div className="modal-backdrop" onPointerDown={(event) => { if (event.target === event.currentTarget) setMoreOpen(false); }}>
        <section className="side-sheet">
          <header><div><small>設定・保存・更新</small><h2>SnapCanvas</h2></div><button onClick={() => setMoreOpen(false)}>×</button></header>
          <div className="system-card">
            <div><small>現在のバージョン</small><strong>v{APP_VERSION.replace(/^v/, "")}</strong></div>
            <div><small>作業データ</small><strong>{saveStatus === "saving" ? "自動保存中" : saveStatus === "error" ? "保存エラー" : "自動保存済み"}</strong></div>
            {storageInfo && <p>端末内 {formatBytes(storageInfo.usage)} / {storageInfo.quota ? formatBytes(storageInfo.quota) : "上限不明"}{storageInfo.persisted ? "・永続保存" : ""}</p>}
            <div className="system-actions"><button onClick={() => void checkUpdates()} disabled={updateStatus === "checking" || updateStatus === "applying"}>{updateStatus === "checking" ? "確認中…" : "更新を確認"}</button>{updateStatus === "available" && <button className="accent" onClick={() => void installUpdate()}>v{releaseInfo?.version}を適用</button>}{rollbackAvailable && <button onClick={() => void rollbackUpdate()}>前の安定版で起動</button>}</div>
            {releaseInfo?.notes?.length ? <details><summary>更新内容</summary><ul>{releaseInfo.notes.map((note) => <li key={note}>{note}</li>)}</ul></details> : null}
          </div>
          <div className="settings-buttons"><button onClick={copySettings}><span>＋</span><div><strong>編集設定をコピー</strong><small>解像度・補正・変形・保存設定</small></div></button><button onClick={pasteSettings}><span>↓</span><div><strong>編集設定を貼り付け</strong><small>別の画像にも同じ設定を適用</small></div></button></div>
          <h3>マイプリセット <small>{presets.length}/10</small></h3>
          {presets.length > 0 && <div className="preset-list">{presets.map((preset, index) => <div key={`${preset.name}-${index}`}><button onClick={() => applyPreset(preset)}><strong>{preset.name}</strong><small>長辺 {preset.longEdge}px・{preset.output.format === "image/png" ? "PNG" : "JPEG"}</small></button><button aria-label={`${preset.name}を削除`} onClick={() => { const next = presets.filter((_, item) => item !== index); setPresets(next); localStorage.setItem(PRESETS_KEY, JSON.stringify(next)); }}>×</button></div>)}</div>}
          <div className="new-preset"><input maxLength={18} placeholder="例：Goodnotes用" value={presetName} onChange={(event) => setPresetName(event.target.value)} /><button disabled={!presetName.trim() || presets.length >= 10} onClick={savePreset}>保存</button></div>
          <hr />
          <button className="danger-soft" onClick={resetAll}>編集内容だけをリセット</button>
          <button className="danger-soft erase-data" onClick={() => void eraseSavedWorkspace()}>端末内の作業データを削除</button>
        </section>
      </div>}

      {helpOpen && <div className="modal-backdrop" onPointerDown={(event) => { if (event.target === event.currentTarget) setHelpOpen(false); }}><section className="help-sheet"><header><div><small>指だけで使えます</small><h2>操作ガイド</h2></div><button onClick={() => setHelpOpen(false)}>×</button></header><div className="gesture-list"><div><span>☝</span><div><strong>1本指で移動</strong><small>画像を好きな位置へ</small></div></div><div><span>↔</span><div><strong>2本指で拡大・縮小</strong><small>回転は固定され、サイズだけ変わります</small></div></div><div><span>◎</span><div><strong>ダブルタップでフィット</strong><small>配置だけをすぐリセット</small></div></div><div><span>◉</span><div><strong>長押しでBefore</strong><small>離すと編集後へ戻る</small></div></div></div><p>解像度変更・トリミング・キャンバス上の配置は、それぞれ独立して管理されます。</p><button className="accent wide" onClick={() => setHelpOpen(false)}>わかりました</button></section></div>}

      {issuePanel}
      {batchProgress && <div className="progress-overlay"><div className="progress-card"><span className="spinner" /><h2>{batchProgress.current} / {batchProgress.total} 処理中</h2><div className="progress-track"><i style={{ width: `${batchProgress.current / batchProgress.total * 100}%` }} /></div><p>残り推定 {elapsedLabel}</p><button onClick={() => { cancelBatchRef.current = true; }}>キャンセル</button></div></div>}
      {busy && !batchProgress && <div className="loading-overlay"><span className="spinner" />高品質で処理中…</div>}
      {toast && <div className={`toast ${toast.tone === "warn" ? "warning" : ""}`}>{toast.tone === "warn" ? "!" : "✓"} {toast.text}</div>}
    </main>
  );
}
