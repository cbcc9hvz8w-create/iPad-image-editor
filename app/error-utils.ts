export type AppErrorCode =
  | "storage-full"
  | "memory"
  | "network"
  | "corrupt-file"
  | "unsupported"
  | "database"
  | "update"
  | "cache"
  | "conflict"
  | "temporary"
  | "unknown";

export type AppIssue = {
  code: AppErrorCode;
  title: string;
  message: string;
  recovery: string;
  retryable: boolean;
};

const ISSUE_COPY: Record<AppErrorCode, Omit<AppIssue, "code">> = {
  "storage-full": {
    title: "保存容量が不足しています",
    message: "作業データを端末へ安全に保存できませんでした。",
    recovery: "不要なSafariデータやファイルを減らしてから、もう一度お試しください。現在の保存済み作業は保持されています。",
    retryable: true,
  },
  memory: {
    title: "作業メモリが不足しています",
    message: "この画像サイズを一度に処理できませんでした。",
    recovery: "他のアプリを閉じるか、出力解像度を下げて再試行してください。元画像と保存済み設定は保持されています。",
    retryable: true,
  },
  network: {
    title: "通信できません",
    message: "更新情報を取得できませんでした。画像編集はそのまま続けられます。",
    recovery: "通信環境を確認してから更新確認をやり直してください。",
    retryable: true,
  },
  "corrupt-file": {
    title: "ファイルが破損している可能性があります",
    message: "画像データを最後まで読み取れませんでした。",
    recovery: "元のアプリで画像を開き直して別名保存し、そのファイルを選び直してください。",
    retryable: false,
  },
  unsupported: {
    title: "未対応の画像形式です",
    message: "この形式は端末のブラウザで読み込めません。",
    recovery: "JPEG、PNG、またはWebPへ変換してから選び直してください。",
    retryable: false,
  },
  database: {
    title: "保存データを読み取れません",
    message: "端末内の作業データに不整合が見つかりました。",
    recovery: "元データは復旧用領域へ保持されます。新しい画像を開くか、再読み込みして再試行してください。",
    retryable: true,
  },
  update: {
    title: "更新を適用できませんでした",
    message: "現在の安定版を維持したまま更新を中止しました。",
    recovery: "通信環境を確認して更新確認をやり直すか、現在の版をそのままお使いください。",
    retryable: true,
  },
  cache: {
    title: "アプリのキャッシュに不整合があります",
    message: "必要なアプリファイルを読み込めませんでした。",
    recovery: "オンラインで再読み込みしてください。直らない場合は「前の安定版で起動」を選べます。",
    retryable: true,
  },
  conflict: {
    title: "別の画面で作業が更新されました",
    message: "古い状態で新しい保存内容を上書きしないため、自動保存を停止しました。",
    recovery: "この画面を再読み込みし、最新の保存状態から再開してください。",
    retryable: false,
  },
  temporary: {
    title: "一時的なエラーが発生しました",
    message: "ブラウザまたはOSの処理を完了できませんでした。",
    recovery: "少し待ってから再試行してください。保存済みの作業は保持されています。",
    retryable: true,
  },
  unknown: {
    title: "処理を完了できませんでした",
    message: "予期しないエラーが発生しました。",
    recovery: "再試行しても直らない場合はアプリを再起動してください。最後の自動保存地点から再開できます。",
    retryable: true,
  },
};

export function issueFor(code: AppErrorCode, details?: string): AppIssue {
  const copy = ISSUE_COPY[code];
  return { code, ...copy, message: details ? `${copy.message}（${details}）` : copy.message };
}

export function classifyError(error: unknown, context?: AppErrorCode): AppIssue {
  const name = error instanceof DOMException ? error.name : error instanceof Error ? error.name : "";
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const message = raw.toLowerCase();

  if (name === "QuotaExceededError" || message.includes("quota") || message.includes("storage full")) return issueFor("storage-full");
  if (name === "ConstraintError" || message.includes("revision conflict") || message.includes("save conflict")) return issueFor("conflict");
  if (name === "NotReadableError" || name === "EncodingError" || message.includes("corrupt")) return issueFor("corrupt-file");
  if (name === "NotSupportedError" || message.includes("unsupported") || message.includes("未対応")) return issueFor("unsupported");
  if (name === "NetworkError" || name === "TypeError" && message.includes("fetch")) return issueFor("network");
  if (message.includes("memory") || message.includes("allocation") || message.includes("canvas size")) return issueFor("memory");
  if (name === "InvalidStateError" || name === "TransactionInactiveError" || message.includes("indexeddb")) return issueFor("database");
  if (context) return issueFor(context, raw && raw.length < 100 ? raw : undefined);
  if (name === "AbortError") return issueFor("temporary");
  return issueFor("unknown", raw && raw.length < 100 ? raw : undefined);
}
