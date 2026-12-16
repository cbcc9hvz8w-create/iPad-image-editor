declare const __APP_VERSION__: string;

export const APP_VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "v1.13.1";

export type ReleaseInfo = {
  version: string;
  releasedAt: string;
  notes: string[];
};

export type UpdateCheck = {
  release: ReleaseInfo;
  available: boolean;
  waiting: boolean;
  rollbackAvailable: boolean;
};

function versionParts(version: string): number[] {
  return version.replace(/^v/, "").split(".").map((part) => Number.parseInt(part, 10) || 0);
}

export function compareVersions(left: string, right: string): number {
  const a = versionParts(left); const b = versionParts(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference) return difference;
  }
  return 0;
}

async function waitForInstallation(registration: ServiceWorkerRegistration): Promise<void> {
  if (registration.waiting || !registration.installing) return;
  await new Promise<void>((resolve) => {
    const worker = registration.installing;
    const timeout = window.setTimeout(resolve, 5000);
    worker?.addEventListener("statechange", () => {
      if (worker.state === "installed" || worker.state === "redundant") {
        window.clearTimeout(timeout);
        resolve();
      }
    });
  });
}

async function workerMessage<T>(type: string): Promise<T | null> {
  const registration = await navigator.serviceWorker.ready;
  const worker = navigator.serviceWorker.controller ?? registration.active;
  if (!worker) return null;
  return new Promise<T | null>((resolve) => {
    const channel = new MessageChannel();
    const timeout = window.setTimeout(() => resolve(null), 2500);
    channel.port1.onmessage = (event) => {
      window.clearTimeout(timeout);
      resolve(event.data as T);
    };
    worker.postMessage({ type }, [channel.port2]);
  });
}

export async function checkForUpdate(): Promise<UpdateCheck> {
  if (!("serviceWorker" in navigator)) throw new DOMException("Service Workerを利用できません", "NotSupportedError");
  const response = await fetch(`./version.json?checked=${Date.now()}`, { cache: "no-store" });
  if (!response.ok) throw new DOMException("更新情報を取得できません", "NetworkError");
  const release = await response.json() as ReleaseInfo;
  const registration = await navigator.serviceWorker.getRegistration("./") ?? await navigator.serviceWorker.ready;
  await registration.update();
  await waitForInstallation(registration);
  const state = await workerMessage<{ rollbackAvailable?: boolean }>("GET_UPDATE_STATE");
  return {
    release,
    available: compareVersions(release.version, APP_VERSION) > 0 || Boolean(registration.waiting),
    waiting: Boolean(registration.waiting),
    rollbackAvailable: Boolean(state?.rollbackAvailable),
  };
}

export async function applyWaitingUpdate(): Promise<void> {
  const registration = await navigator.serviceWorker.getRegistration("./") ?? await navigator.serviceWorker.ready;
  await registration.update();
  await waitForInstallation(registration);
  if (!registration.waiting) throw new DOMException("適用できる更新がまだありません", "InvalidStateError");
  await new Promise<void>((resolve) => {
    const timeout = window.setTimeout(resolve, 5000);
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      window.clearTimeout(timeout);
      resolve();
    }, { once: true });
    registration.waiting?.postMessage({ type: "SKIP_WAITING" });
  });
  window.location.reload();
}

export async function rollbackToPreviousVersion(): Promise<void> {
  const result = await workerMessage<{ ok?: boolean }>("ROLLBACK");
  if (!result?.ok) throw new DOMException("以前の安定版が見つかりません", "InvalidStateError");
  const url = new URL(window.location.href);
  url.searchParams.set("rollback", String(Date.now()));
  window.location.replace(url);
}
