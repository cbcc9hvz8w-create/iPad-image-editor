import { cloneEdit, type EditState } from "./image-utils";

const DB_NAME = "snapcanvas-workspace";
const DB_VERSION = 2;
export const SESSION_SCHEMA_VERSION = 2;
const ACTIVE_SESSION_ID = "active";

export type CollageSnapshot<T = File> = {
  selected: number;
  layers: { source: T; x: number; y: number; width: number; height: number; scale: number }[];
};

type StoredSession = {
  collage?: CollageSnapshot<string>;
  id: typeof ACTIVE_SESSION_ID;
  schemaVersion: number;
  revision: number;
  updatedAt: number;
  fileIds: string[];
  edit: EditState;
  cropRatio: string;
  [key: string]: unknown;
};

type StoredFile = {
  id: string;
  position: number;
  fingerprint: string;
  blob: Blob | ArrayBuffer;
  name: string;
  type: string;
  lastModified: number;
  size: number;
};

export type WorkspaceSnapshot = {
  collage?: CollageSnapshot;
  files: File[];
  edit: EditState;
  cropRatio: string;
  revision: number;
  updatedAt: number;
};

export type BatchJob = {
  id: string;
  total: number;
  completed: number;
  status: "running" | "paused" | "complete";
  createdAt: number;
  updatedAt: number;
};

export type BatchOutput = {
  id: string;
  jobId: string;
  index: number;
  blob: Blob | ArrayBuffer;
  fileName: string;
  type: string;
};

let databasePromise: Promise<IDBDatabase> | null = null;

function requestPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error ?? new DOMException("保存処理が中断されました", "AbortError"));
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed"));
  });
}

function openDatabase(): Promise<IDBDatabase> {
  if (databasePromise) return databasePromise;
  databasePromise = new Promise((resolve, reject) => {
    let settled = false;
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains("sessions")) database.createObjectStore("sessions", { keyPath: "id" });
      if (!database.objectStoreNames.contains("files")) database.createObjectStore("files", { keyPath: "id" });
      if (!database.objectStoreNames.contains("batchJobs")) database.createObjectStore("batchJobs", { keyPath: "id" });
      if (!database.objectStoreNames.contains("batchOutputs")) {
        const outputs = database.createObjectStore("batchOutputs", { keyPath: "id" });
        outputs.createIndex("jobId", "jobId", { unique: false });
      }
      if (!database.objectStoreNames.contains("recovery")) database.createObjectStore("recovery", { keyPath: "id" });
    };
    request.onsuccess = () => {
      const database = request.result;
      if (settled) {
        database.close();
        return;
      }
      settled = true;
      database.onversionchange = () => database.close();
      resolve(database);
    };
    request.onerror = () => {
      if (settled) return;
      settled = true;
      databasePromise = null;
      reject(request.error ?? new Error("IndexedDB could not be opened"));
    };
    request.onblocked = () => {
      if (settled) return;
      settled = true;
      databasePromise = null;
      reject(new DOMException("別の画面がデータベース更新を妨げています", "InvalidStateError"));
    };
  });
  return databasePromise;
}

function fastHash(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

async function digestBytes(bytes: Uint8Array): Promise<string> {
  if (!crypto.subtle) return fastHash(Array.from(bytes.slice(0, 4096)).join(","));
  const digest = await crypto.subtle.digest("SHA-256", bytes.slice().buffer as ArrayBuffer);
  return Array.from(new Uint8Array(digest).slice(0, 12), (item) => item.toString(16).padStart(2, "0")).join("");
}

export async function fingerprintFile(file: File): Promise<string> {
  const chunkSize = 64 * 1024;
  const head = new Uint8Array(await file.slice(0, chunkSize).arrayBuffer());
  const tailStart = Math.max(head.byteLength, file.size - chunkSize);
  const tail = new Uint8Array(await file.slice(tailStart).arrayBuffer());
  const metadata = new TextEncoder().encode(`${file.name}\u0000${file.type}\u0000${file.size}\u0000${file.lastModified}`);
  const sample = new Uint8Array(metadata.length + head.length + tail.length);
  sample.set(metadata, 0);
  sample.set(head, metadata.length);
  sample.set(tail, metadata.length + head.length);
  return digestBytes(sample);
}

function isEditState(value: unknown): value is EditState {
  if (!value || typeof value !== "object") return false;
  const edit = value as Partial<EditState>;
  return Boolean(
    edit.crop && edit.transform && edit.filters && edit.output
    && Number.isFinite(edit.outputWidth) && Number.isFinite(edit.outputHeight)
    && edit.outputWidth! > 0 && edit.outputHeight! > 0,
  );
}

function migrateSession(value: unknown): StoredSession {
  if (!value || typeof value !== "object") throw new DOMException("保存データが破損しています", "DataError");
  const raw = value as Partial<StoredSession>;
  if ((raw.schemaVersion ?? 1) > SESSION_SCHEMA_VERSION) throw new DOMException("新しい形式の保存データです", "VersionError");
  const migrated: StoredSession = {
    ...raw,
    id: ACTIVE_SESSION_ID,
    schemaVersion: SESSION_SCHEMA_VERSION,
    revision: Number(raw.revision ?? 0),
    updatedAt: Number(raw.updatedAt ?? Date.now()),
    fileIds: Array.isArray(raw.fileIds) ? raw.fileIds.filter((item): item is string => typeof item === "string") : [],
    edit: raw.edit as EditState,
    cropRatio: typeof raw.cropRatio === "string" ? raw.cropRatio : "free",
  };
  if (!migrated.fileIds.length || !isEditState(migrated.edit)) throw new DOMException("保存データが不完全です", "DataError");
  return migrated;
}

async function backupForRecovery(raw: unknown, reason: string): Promise<void> {
  try {
    const database = await openDatabase();
    const transaction = database.transaction("recovery", "readwrite");
    transaction.objectStore("recovery").put({ id: `recovery:${Date.now()}`, savedAt: Date.now(), reason, raw });
    await transactionDone(transaction);
  } catch {
    // A recovery backup is best effort; never replace the original session record.
  }
}

// Some WebKit contexts allow IndexedDB but reject Blob/File records.
// Probe once per session, keeping the original bytes in either format.
// Convert before starting any write transaction so it stays active.
let blobSupport: Promise<boolean> | undefined;
function canStoreBlobs(database: IDBDatabase) {
  return blobSupport ??= (async () => {
    try {
      const tx = database.transaction("recovery", "readwrite");
      const store = tx.objectStore("recovery");
      store.put({ id: "blob-test", blob: new Blob(["1"]) });
      store.delete("blob-test");
      await transactionDone(tx);
      return true;
    } catch {
      return false;
    }
  })();
}

export async function replaceWorkspace(
  selectedFiles: File[],
  edit: EditState,
  cropRatio: string,
  collage?: CollageSnapshot,
): Promise<{ files: File[]; revision: number; skippedDuplicates: number }> {
  const unique: Array<{ file: File; fingerprint: string }> = [];
  const seen = new Set<string>();
  for (const file of selectedFiles) {
    const fingerprint = await fingerprintFile(file);
    if (seen.has(fingerprint)) continue;
    seen.add(fingerprint);
    unique.push({ file, fingerprint });
  }
  if (!unique.length) throw new DOMException("保存できる画像がありません", "DataError");

  const database = await openDatabase();
  // Layer files share the workspace transaction, but are not batch inputs.
  // Keep repeated pastes as distinct layers even when their bytes match.
  const records = [...unique, ...(collage?.layers.map(({ source }, i) => ({
    file: source, fingerprint: "layer-" + i,
  })) ?? [])];
  const buffers = await canStoreBlobs(database) ? null : await Promise.all(records.map(item => item.file.arrayBuffer()));
  const transaction = database.transaction(["sessions", "files", "batchJobs", "batchOutputs"], "readwrite");
  const sessions = transaction.objectStore("sessions");
  const previous = await requestPromise(sessions.get(ACTIVE_SESSION_ID)) as StoredSession | undefined;
  const revision = Number(previous?.revision ?? 0) + 1;
  const fileStore = transaction.objectStore("files");
  fileStore.clear();
  transaction.objectStore("batchJobs").clear();
  transaction.objectStore("batchOutputs").clear();

  const ids = records.map(({ file, fingerprint }, position) => {
    const id = `active:${position}:${fingerprint}`;
    const record: StoredFile = {
      id,
      position,
      fingerprint,
      blob: buffers?.[position] ?? file,
      name: file.name,
      type: file.type,
      lastModified: file.lastModified,
      size: file.size,
    };
    fileStore.put(record);
    return id;
  });
  const session: StoredSession = {
    id: ACTIVE_SESSION_ID,
    schemaVersion: SESSION_SCHEMA_VERSION,
    revision,
    updatedAt: Date.now(),
    fileIds: ids.slice(0, unique.length),
    collage: collage && {
      selected: collage.selected,
      layers: collage.layers.map((layer, i) => ({ ...layer, source: ids[unique.length + i] })),
    },
    edit: cloneEdit(edit),
    cropRatio,
  };
  sessions.put(session);
  await transactionDone(transaction);
  return { files: unique.map((item) => item.file), revision, skippedDuplicates: selectedFiles.length - unique.length };
}

export async function loadWorkspace(): Promise<WorkspaceSnapshot | null> {
  const database = await openDatabase();
  const transaction = database.transaction(["sessions", "files"], "readonly");
  const raw = await requestPromise(transaction.objectStore("sessions").get(ACTIVE_SESSION_ID));
  if (!raw) {
    await transactionDone(transaction);
    return null;
  }
  try {
    const session = migrateSession(raw);
    const layerIds = session.collage?.layers.map(layer => layer.source) ?? [];
    const requests = [...session.fileIds, ...layerIds].map((id) => requestPromise(transaction.objectStore("files").get(id)) as Promise<StoredFile | undefined>);
    const records = await Promise.all(requests);
    await transactionDone(transaction);
    const originals = records.splice(session.fileIds.length);
    if (records.some((record) => !record)) throw new DOMException("元画像の一部が見つかりません", "DataError");
    const toFile = (record: StoredFile) => new File([record.blob], record.name, { type: record.type, lastModified: record.lastModified });
    const files = records.map(record => toFile(record!));
    const collage = session.collage && originals.length >= 2 && originals.every(Boolean) ? {
      selected: session.collage.selected,
      layers: session.collage.layers.map((layer, i) => ({ ...layer, source: toFile(originals[i]!) })),
    } : undefined;
    return { files, collage, edit: cloneEdit(session.edit), cropRatio: session.cropRatio, revision: session.revision, updatedAt: session.updatedAt };
  } catch (error) {
    await backupForRecovery(raw, error instanceof Error ? error.message : "migration failed");
    throw error;
  }
}

export async function saveWorkspaceEdit(edit: EditState, cropRatio: string, expectedRevision: number): Promise<number> {
  const database = await openDatabase();
  const transaction = database.transaction("sessions", "readwrite");
  const store = transaction.objectStore("sessions");
  const current = await requestPromise(store.get(ACTIVE_SESSION_ID)) as StoredSession | undefined;
  if (!current) throw new DOMException("保存先がありません", "InvalidStateError");
  if (current.revision !== expectedRevision) throw new DOMException("revision conflict", "ConstraintError");
  const revision = expectedRevision + 1;
  store.put({ ...current, schemaVersion: SESSION_SCHEMA_VERSION, revision, updatedAt: Date.now(), edit: cloneEdit(edit), cropRatio });
  await transactionDone(transaction);
  return revision;
}

export async function clearWorkspace(): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction(["sessions", "files", "batchJobs", "batchOutputs"], "readwrite");
  transaction.objectStore("sessions").clear();
  transaction.objectStore("files").clear();
  transaction.objectStore("batchJobs").clear();
  transaction.objectStore("batchOutputs").clear();
  await transactionDone(transaction);
}

export async function batchJobId(files: File[], edit: EditState): Promise<string> {
  const fingerprints: string[] = [];
  for (const file of files) fingerprints.push(await fingerprintFile(file));
  return `batch:${fastHash(JSON.stringify({ fingerprints, edit }))}`;
}

export async function beginOrResumeBatch(id: string, total: number): Promise<BatchJob> {
  const database = await openDatabase();
  const transaction = database.transaction("batchJobs", "readwrite");
  const store = transaction.objectStore("batchJobs");
  const existing = await requestPromise(store.get(id)) as BatchJob | undefined;
  const job: BatchJob = existing ?? { id, total, completed: 0, status: "running", createdAt: Date.now(), updatedAt: Date.now() };
  const next = { ...job, total, status: "running" as const, updatedAt: Date.now() };
  store.put(next);
  await transactionDone(transaction);
  return next;
}

export async function saveBatchOutput(jobId: string, index: number, file: File, total: number): Promise<void> {
  const database = await openDatabase();
  const blob = await canStoreBlobs(database) ? file : await file.arrayBuffer();
  const transaction = database.transaction(["batchJobs", "batchOutputs"], "readwrite");
  const jobs = transaction.objectStore("batchJobs");
  const current = await requestPromise(jobs.get(jobId)) as BatchJob | undefined;
  const output: BatchOutput = { id: `${jobId}:${index}`, jobId, index, blob, fileName: file.name, type: file.type };
  transaction.objectStore("batchOutputs").put(output);
  jobs.put({
    ...(current ?? { id: jobId, total, createdAt: Date.now() }),
    id: jobId,
    total,
    completed: Math.max(current?.completed ?? 0, index + 1),
    status: index + 1 >= total ? "complete" : "running",
    updatedAt: Date.now(),
  } satisfies BatchJob);
  await transactionDone(transaction);
}

export async function pauseBatch(jobId: string): Promise<void> {
  const database = await openDatabase();
  const transaction = database.transaction("batchJobs", "readwrite");
  const store = transaction.objectStore("batchJobs");
  const current = await requestPromise(store.get(jobId)) as BatchJob | undefined;
  if (current) store.put({ ...current, status: "paused", updatedAt: Date.now() });
  await transactionDone(transaction);
}

export async function loadBatchOutputs(jobId: string): Promise<BatchOutput[]> {
  const database = await openDatabase();
  const transaction = database.transaction("batchOutputs", "readonly");
  const index = transaction.objectStore("batchOutputs").index("jobId");
  const records = await requestPromise(index.getAll(IDBKeyRange.only(jobId))) as BatchOutput[];
  await transactionDone(transaction);
  return records.sort((left, right) => left.index - right.index);
}

export async function storageEstimate(): Promise<{ usage: number; quota: number; persisted: boolean }> {
  const estimate = await navigator.storage?.estimate?.();
  const persisted = await navigator.storage?.persisted?.().catch(() => false) ?? false;
  return { usage: estimate?.usage ?? 0, quota: estimate?.quota ?? 0, persisted };
}

export async function requestPersistentStorage(): Promise<boolean> {
  return navigator.storage?.persist?.().catch(() => false) ?? false;
}
