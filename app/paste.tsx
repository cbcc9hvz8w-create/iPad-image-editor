import { useEffect, useRef, useState } from "react";

function asImageFile(blob: Blob) {
  if (blob instanceof File && blob.name) return blob;
  const extension = blob.type.split("/")[1]?.split("+")[0] || "png";
  return new File([blob], `貼り付け-${Date.now()}.${extension}`, { type: blob.type });
}

export function pastedImages(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files = Array.from(data.files ?? []).filter(file => file.type.startsWith("image/"));
  // Most browsers expose the same files in both collections.
  if (files.length) return files.map(asImageFile);
  return Array.from(data.items ?? []).flatMap(item => {
    const file = item.kind === "file" && item.type.startsWith("image/") ? item.getAsFile() : null;
    return file ? [asImageFile(file)] : [];
  });
}

async function readImages() {
  const items = await navigator.clipboard.read();
  // A single image may have several representations. Read one per item.
  const results = await Promise.all(items.map(async item => {
    const type = item.types.includes("image/png") ? "image/png" : item.types.find(t => t.startsWith("image/"));
    return type ? asImageFile(await item.getType(type)) : null;
  }));
  return results.filter((file): file is File => !!file);
}

export function PasteButton({ compact, disabled, onImages, label }: {
  compact?: boolean; disabled: boolean; onImages: (files: File[]) => void; label?: string;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [message, setMessage] = useState("");
  const [reading, setReading] = useState(false);
  const request = useRef(0);

  useEffect(() => {
    function onPaste(event: ClipboardEvent) {
      if (disabled) return;
      const files = pastedImages(event.clipboardData);
      if (!files.length) {
        if (dialog.current?.open) {
          event.preventDefault();
          setMessage("画像がありません。写真やスクリーンショットをコピーしてください。");
        }
        return;
      }
      event.preventDefault();
      request.current++;
      setReading(false);
      dialog.current?.close();
      onImages(files);
    }
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [disabled, onImages]);

  useEffect(() => () => { request.current++; }, []);

  async function paste() {
    const id = ++request.current;
    setReading(true);
    try {
      // Call read() within the tap gesture, before any await (iPadOS).
      const files = await readImages();
      if (id !== request.current) return;
      if (files.length) {
        onImages(files);
        return;
      }
      setMessage("画像がありません。画像のリンクではなく、画像をコピーしてください。");
    } catch {
      if (id !== request.current) return;
      setMessage("自動で読み取れませんでした。下の枠を長押しして「ペースト」を選んでください。");
    } finally {
      setReading(false);
    }
    dialog.current?.showModal();
  }

  return <>
    <button className={compact ? "change-photo-button paste-short" : "secondary-action paste-action"}
      onClick={paste} disabled={disabled || reading} aria-label={label ?? "画像を貼り付け"} title="画像を貼り付け（⌘V）">
      {compact && <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M8 5H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1h-3M8 15h8m-4-4v8" />
        <rect x="8" y="3" width="8" height="4" rx="1.5"/>
      </svg>}
      <span>{label ?? (compact ? "貼り付け" : "画像を貼り付け")}</span>
    </button>
    <dialog className="paste-dialog" ref={dialog} aria-label="画像のペースト">
      <h2>画像を貼り付け</h2>
      <p role="status">{message}</p>
      <textarea aria-label="長押ししてペースト" placeholder="ここを長押ししてペースト" autoFocus
        inputMode="none" value="" onChange={() => {}} />
      <button className="secondary-action" onClick={() => dialog.current?.close()}>閉じる</button>
    </dialog>
  </>;
}
