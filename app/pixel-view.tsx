import { useEffect, useState } from "react";

type Dimensions = { width: number; height: number };
export function pixels({ width, height }: Dimensions) {
  return `${Math.round(width).toLocaleString()} × ${Math.round(height).toLocaleString()} px`;
}

// Use the actual exported PNG, including on screens where the editing
// canvas is resolution-limited. Scrolling never changes the saved edit.
export function PixelView({ image, size, label }: {
  image: Blob | string | null;
  size: Dimensions;
  label: string;
}) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    if (!image || typeof image === "string") return;
    const src = URL.createObjectURL(image);
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [image]);
  const src = typeof image === "string" ? image : image && url;
  return <div className="pixel-view" tabIndex={0} aria-label={label}>
    {src ? <img src={src} alt={label} draggable={false} style={{width:size.width, height:size.height}}/>
      : <span>原寸画像を準備中…</span>}
  </div>;
}
