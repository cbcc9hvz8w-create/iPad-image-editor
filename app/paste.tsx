import { useEffect, useRef, useState } from "react";

function asImageFile(blob: Blob) {
  if (blob instanceof File && blob.name) return blob;
  const extension = blob.type.split("/")[1]?.split("+")[0] || "png";
  return new File([blob], `貼り付け-${Date.now()}.${extension}`, { type: blob.type });
}

export function pastedImage(data: DataTransfer | null) {
  if (!data) return;
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
    const file = item.getAsFile();
    if (file) return asImageFile(file);
  }
  const file = Array.from(data.files ?? []).find(file => file.type.startsWith("image/"));
  if (file) return asImageFile(file);
}

async function readImage() {
  const items = await navigator.clipboard.read();
  for (const item of items) {
    const type = item.types.includes("image/png") ? "image/png" : item.types.find(t => t.startsWith("image/"));
    if (type) return asImageFile(await item.getType(type));
  }
}

export function PasteButton({ compact, disabled, onImage }: {
  compact?: boolean; disabled: boolean; onImage: (file: File) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [message, setMessage] = useState("");
  const [reading, setReading] = useState(false);
  const request = useRef(0);

  useEffect(() => {
    function onPaste(event: ClipboardEvent) {
      if (disabled) return;
      const file = pastedImage(event.clipboardData);
      if (!file) {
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
      onImage(file);
    }
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [disabled, onImage]);

  async function paste() {
    const id = ++request.current;
    setReading(true);
    try {
      // Call read() within the tap gesture, before any await (iPadOS).
      const file = await readImage();
      if (id !== request.current) return;
      if (file) {
        onImage(file);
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
      onClick={paste} disabled={disabled || reading} aria-label="画像を貼り付け" title="画像を貼り付け（⌘V）">
      {compact && <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M8 5H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1h-3M8 15h8m-4-4v8" />
        <rect x="8" y="3" width="8" height="4" rx="1.5"/>
      </svg>}
      <span>{compact ? "貼り付け" : "画像を貼り付け"}</span>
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
