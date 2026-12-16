import { useEffect, useRef, useState, type PointerEvent } from "react";
import { canvasBlob, type SourceImage } from "./image-utils";

function arrange(images: SourceImage[]) {
  const columns = Math.ceil(Math.sqrt(images.length));
  const rows = Math.ceil(images.length / columns);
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

export function Collage({ images, close, finish, fail }: {
  images: SourceImage[]; close: () => void; finish: (file: File) => Promise<void>; fail: (error: unknown) => void;
}) {
  const [layout, setLayout] = useState(() => arrange(images));
  const [selected, setSelected] = useState(images.length - 1);
  const [saving, setSaving] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  const points = useRef(new Map<number, { x: number; y: number }>()).current;

  useEffect(() => { if (canvas.current) draw(canvas.current, layout, selected); }, [layout, selected]);
  useEffect(() => () => images.forEach(image => URL.revokeObjectURL(image.url)), [images]);

  function pointer(event: PointerEvent<HTMLCanvasElement>) {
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

  async function save() {
    setSaving(true);
    try {
      const result = document.createElement("canvas");
      draw(result, layout);
      const blob = await canvasBlob(result, "image/png", 1);
      await finish(new File([blob], "SnapCanvas-collage.png", { type: blob.type }));
    } catch (error) {
      fail(error);
    } finally {
      setSaving(false);
    }
  }

  return <main className="editor-shell">
    <header className="topbar">
      <button className="icon-button back-button" aria-label="並べる操作をやめる" disabled={saving} onClick={close}>‹</button>
      <div className="size-pill"><small>透明背景の合成キャンバス</small><strong>{layout.width} × {layout.height} px</strong></div>
      <button className="done-button" style={{justifySelf:"end"}} onClick={save} disabled={saving}>この並びで編集</button>
    </header>
    <section className="workspace"><div className="stage">
      <div className="canvas-wrap collage-canvas-wrap" style={{aspectRatio: String(layout.width / layout.height)}}>
        <canvas ref={canvas} aria-label="複数画像を並べるキャンバス" onPointerDown={pointer} onPointerMove={pointer} onPointerUp={pointer} onPointerCancel={pointer}/>
      </div>
      <div className="stage-status">画像をタップして選択・1本指で移動・2本指で拡縮</div>
    </div></section>
    {saving && <div className="loading-overlay">合成画像を準備中…</div>}
  </main>;
}
