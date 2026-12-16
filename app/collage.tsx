import { useEffect, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { canvasBlob, loadImageFile, type SourceImage } from "./image-utils";
import type { CollageSnapshot } from "./persistence";
import { PixelView, pixels } from "./pixel-view";
import { PasteButton } from "./paste";

function arrange(images: SourceImage[]) {
  const columns = Math.max(1, Math.ceil(Math.sqrt(images.length)));
  const rows = Math.max(1, Math.ceil(images.length / columns));
  const width = 1600, height = Math.max(900, Math.round(width * rows / columns));
  const cw = width / columns, ch = height / rows;
  const layers = images.map((source, index) => {
    const fit = .84 * Math.min(cw / source.width, ch / source.height);
    return {
      source, x: cw * (index % columns + .5), y: ch * (Math.floor(index / columns) + .5),
      width: source.width * fit, height: source.height * fit, scale: 1,
    };
  });
  return { width, height, layers };
}

// When the grid changes, keep each image's drag offset and zoom relative
// to its cell. A new paste should not undo manual adjustments.
function reflow(old: ReturnType<typeof arrange>, sources: SourceImage[]) {
  const previous = arrange(old.layers.map(layer => layer.source));
  const next = arrange(sources);
  for (const layer of next.layers) {
    const index = old.layers.findIndex(item => item.source === layer.source);
    if (index < 0) continue;
    const before = previous.layers[index], moved = old.layers[index];
    const ratio = layer.width / before.width;
    layer.x += (moved.x - before.x) * ratio;
    layer.y += (moved.y - before.y) * ratio;
    layer.scale = moved.scale;
  }
  return next;
}

function draw(canvas: HTMLCanvasElement, layout: ReturnType<typeof arrange>, selected?: number) {
  canvas.width = layout.width;
  canvas.height = layout.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw Error("Canvasを利用できません");
  ctx.imageSmoothingQuality = "high";
  layout.layers.forEach((layer, index) => {
    const w = layer.width * layer.scale, h = layer.height * layer.scale;
    ctx.drawImage(layer.source.image, layer.x - w / 2, layer.y - h / 2, w, h);
    if (index === selected) {
      ctx.strokeStyle = "#2166f3";
      ctx.lineWidth = 3;
      ctx.setLineDash([8, 6]);
      ctx.strokeRect(layer.x - w / 2, layer.y - h / 2, w, h);
    }
  });
}

export function Collage({ images, restored, close, finish, fail }: {
  images: SourceImage[];
  restored?: CollageSnapshot;
  close: () => void;
  finish: (file: File, snapshot: CollageSnapshot) => Promise<void>;
  fail: (error: unknown) => void;
}) {
  const [layout, setLayout] = useState(() => {
    const initial = arrange(images);
    if (restored) initial.layers = restored.layers.map((layer, i) => ({ ...layer, source: images[i] }));
    return initial;
  });
  const initialLayout = useRef(layout);
  const [selected, setSelected] = useState(restored?.selected ?? images.length - 1);
  const [saving, setSaving] = useState(false);
  const [adding, setAdding] = useState(false);
  const [notice, setNotice] = useState("");
  const picker = useRef<HTMLInputElement>(null);
  const owned = useRef(new Set(images));
  const pending = useRef(false);
  const count = layout.layers.length;
  const layer = layout.layers[selected];
  const [inspect, setInspect] = useState(false);
  const busy = saving || adding;
  const canvas = useRef<HTMLCanvasElement>(null);
  const points = useRef(new Map<number, { x: number; y: number }>()).current;

  useEffect(() => { if (canvas.current) draw(canvas.current, layout, selected); }, [layout, selected]);
  useEffect(() => {
    const sources = owned.current;
    return () => sources.forEach(image => URL.revokeObjectURL(image.url));
  }, []);

  async function add(files: File[]) {
    if (pending.current || !files.length) return;
    pending.current = true;
    setAdding(true);
    setNotice("");
    points.clear();
    const loaded: SourceImage[] = [];
    try {
      for (const file of files) loaded.push(await loadImageFile(file));
      const next = reflow(layout, [...layout.layers.map(layer => layer.source), ...loaded]);
      loaded.forEach(image => owned.current.add(image));
      setLayout(next);
      setInspect(false);
      setSelected(next.layers.length - 1);
    } catch (error) {
      loaded.forEach(image => URL.revokeObjectURL(image.url));
      fail(error);
    } finally {
      pending.current = false;
      setAdding(false);
    }
  }

  function remove() {
    setInspect(false);
    const source = layout.layers[selected]?.source;
    if (!source || busy) return;
    points.clear();
    setLayout(reflow(layout, layout.layers.filter(layer => layer.source !== source).map(layer => layer.source)));
    setSelected(Math.min(selected, count - 2));
    owned.current.delete(source);
    URL.revokeObjectURL(source.url);
    setNotice("");
  }

  function pointer(event: PointerEvent<HTMLCanvasElement>) {
    if (busy) return;
    setNotice("");
    const rect = event.currentTarget.getBoundingClientRect();
    const x = (event.clientX - rect.left) * layout.width / rect.width;
    const y = (event.clientY - rect.top) * layout.height / rect.height;
    if (event.type === "pointerdown") {
      if (points.size >= 2) return;
      if (!points.size) {
        const index = [...layout.layers].reverse().findIndex(layer =>
          Math.abs(x - layer.x) <= layer.width * layer.scale / 2 &&
          Math.abs(y - layer.y) <= layer.height * layer.scale / 2);
        if (index < 0) return;
        setSelected(layout.layers.length - 1 - index);
      }
      event.currentTarget.setPointerCapture(event.pointerId);
      points.set(event.pointerId, { x, y });
      return;
    }
    const last = points.get(event.pointerId);
    if (!last) return;
    if (event.type !== "pointermove") {
      points.delete(event.pointerId);
      return;
    }
    const other = Array.from(points.values()).find(point => point !== last);
    points.set(event.pointerId, { x, y });
    setLayout(old => ({ ...old, layers: old.layers.map((layer, i) => {
      if (i !== selected) return layer;
      if (!other) return { ...layer, x: layer.x + x - last.x, y: layer.y + y - last.y };
      const ratio = Math.hypot(x - other.x, y - other.y) / Math.max(1, Math.hypot(last.x - other.x, last.y - other.y));
      return { ...layer, scale: Math.max(.1, Math.min(8, layer.scale * ratio)) };
    }) }));
  }

  async function renderPng() {
    const result = document.createElement("canvas");
    try {
      draw(result, layout);
      return await canvasBlob(result, "image/png", 1);
    } finally {
      result.width = 0;
    }
  }

  async function save(copy: boolean) {
    if (pending.current || count < 2) return;
    // Reuse the edited PNG and its history if nothing moved.
    if (!copy && restored && initialLayout.current === layout) return close();
    pending.current = true;
    setSaving(true);
    setNotice("");
    try {
      if (copy) {
        // Keep the clipboard write in the original iPad tap gesture.
        await navigator.clipboard.write([new ClipboardItem({ "image/png": renderPng() })]);
        setNotice("1枚の画像としてコピーしました");
      } else {
        const blob = await renderPng();
        await finish(new File([blob], "SnapCanvas-collage.png", { type: blob.type }), {
          selected,
          layers: layout.layers.map(({ source, ...placement }) => ({ ...placement, source: source.file })),
        });
      }
    } catch (error) {
      if (copy) setNotice("コピーできません。「この並びで編集」から保存できます");
      else fail(error);
    } finally {
      pending.current = false;
      setSaving(false);
    }
  }

  return <main className="editor-shell collage-editor">
    <header className="topbar">
      <button className="icon-button back-button" aria-label="並べる操作をやめる" disabled={busy} onClick={close}>‹</button>
      <div className="size-pill"><small>画像を並べる</small><strong>{count}枚</strong></div>
      <button className="done-button" style={{justifySelf:"end"}} onClick={() => save(false)} disabled={busy || count < 2}>この並びで編集</button>
    </header>
    <section className="workspace"><div className={inspect && layer ? "stage inspecting" : "stage"}>
      {inspect && layer && <PixelView image={layer.source.url} size={layer.source} label="選択画像の原寸"/>}
      {layer && <button className="layer-info" onClick={() => setInspect(!inspect)}>
        {inspect ? "原寸 100%・並びに戻る" : `元画像 ${pixels(layer.source)} ・原寸表示`}
        <small>配置 {pixels({width:layer.width * layer.scale,height:layer.height * layer.scale})} ／ 合成 {pixels(layout)}</small>
      </button>}
      {!count && <div className="collage-intro">
        <strong>コピーした画像を貼り付け</strong>
        <p>画像をコピーするたびに、下の「貼り付け」を押してください。写真からも追加できます。</p>
      </div>}
      <div className="canvas-wrap collage-canvas-wrap" style={{display: count ? "grid" : "none", aspectRatio: String(layout.width / layout.height), "--canvas-ratio": layout.width / layout.height} as CSSProperties}>
        <canvas ref={canvas} aria-label="複数画像を並べるキャンバス" onPointerDown={pointer} onPointerMove={pointer} onPointerUp={pointer} onPointerCancel={pointer}/>
      </div>
      <div className="stage-status" role="status">{notice || (count === 0 ? "キーボードでは ⌘V" : count === 1 ? "次の画像をコピーして貼り付けてください" : "1本指で移動・2本指で拡縮")}</div>
    </div></section>
    <footer className="collage-tools">
      <PasteButton label="貼り付け" disabled={busy} onImages={add} />
      <button disabled={busy} onClick={() => picker.current?.click()}>写真を追加</button>
      <input ref={picker} hidden type="file" accept="image/*" multiple onChange={event => {
        const files = Array.from(event.target.files ?? []);
        event.target.value = "";
        void add(files);
      }}/>
      <button disabled={busy || selected < 0} onClick={remove}>選択を削除</button>
      <button className="collage-copy" disabled={busy || count < 2} onClick={() => save(true)}>1枚にしてコピー</button>
    </footer>
    {busy && <div className="loading-overlay">{adding ? "画像を追加中…" : "合成画像を準備中…"}</div>}
  </main>;
}
