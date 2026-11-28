import { Capacitor, registerPlugin } from "@capacitor/core";
import type { PluginListenerHandle } from "@capacitor/core";
import scheduleWorkerUrl from "./local-worker?worker&url";
/** Site statique : mêmes calculs locaux qu'Android, archives GTFS servies par le site lui-même */
export const STATIC_SITE = import.meta.env["VITE_STATIC"] === "1" && !Capacitor.isNativePlatform();
export const AUTONOMOUS = Capacitor.getPlatform() === "android" || STATIC_SITE;
type Source = "cts" | "ter";
interface Status { checked: number; revision: string; etag?: string; modified?: string; error?: string; expired?: boolean; validUntil?: string; bundled?: boolean }
interface GtfsBridge { sync(o: { manual: boolean }): Promise<Record<Source, Status>>; read(o: { source: Source; revision: string }): Promise<{ path?: string; data?: string; bytes?: Uint8Array }> }

/**
 * Archives du site (publiées chaque jour depuis transport.data.gouv.fr par scripts/fetch-open-data.mjs) :
 * /data/manifest.json décrit la révision de chacune ; l'archive n'est relue que si sa révision a changé.
 */
const webGtfs: GtfsBridge = {
  async sync() {
    const r = await fetch("/data/manifest.json", { cache: "no-store" });
    if (!r.ok) throw Error("Données horaires indisponibles sur ce site (HTTP " + r.status + ")");
    const m = (await r.json()) as { sources?: Partial<Record<Source, { revision?: string; publishedAt?: string }>> };
    const out = {} as Record<Source, Status>;
    for (const s of ["cts", "ter"] as Source[]) {
      const { revision, publishedAt } = m.sources?.[s] ?? {};
      if (!revision) throw Error("Manifeste de données incomplet : " + s.toUpperCase());
      out[s] = { revision, checked: Date.now(), modified: publishedAt };
    }
    return out;
  },
  async read({ source, revision }) {
    const r = await fetch(`/data/${source}.zip?v=${encodeURIComponent(revision)}`);
    if (!r.ok) throw Error("Archive " + source.toUpperCase() + " indisponible (HTTP " + r.status + ")");
    return { bytes: new Uint8Array(await r.arrayBuffer()) };
  }
};
const nativeGtfs = registerPlugin<GtfsBridge & {
  cached(): Promise<Record<Source, Status>>;
  addListener(event: "networkReady", listener: () => void): Promise<PluginListenerHandle>;
}>("KummGtfs");
const Gtfs = STATIC_SITE ? webGtfs : nativeGtfs;

export function onScheduleNetworkReady(listener: () => void): void {
  if (!STATIC_SITE) void nativeGtfs.addListener("networkReady", listener).catch(console.warn);
}
export let LOCAL_STATUS: Partial<Record<Source, Status>> = {};
/** État visible du chargement des horaires et des erreurs de synchronisation. */
export const LOCAL_STATE: { phase: "idle" | "loading" | "error"; error?: string; since: number } = { phase: "idle", since: 0 };
function setState(phase: "idle" | "loading" | "error", error?: string): void {
  LOCAL_STATE.phase = phase; LOCAL_STATE.error = error; LOCAL_STATE.since = Date.now();
  window.dispatchEvent(new Event("kumm:gtfs-state"));
}
let worker: Worker | undefined, seq = 0, startup: Promise<void> | undefined;
const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
function createScheduleWorker(): Worker {
  const next = new Worker(scheduleWorkerUrl, { type: "module" });
  next.onmessage = e => {
    const p = pending.get(e.data.id);
    if (!p || worker !== next) return;
    pending.delete(e.data.id);
    if (e.data.error) p.reject(Error(e.data.error));
    else p.resolve(e.data.result);
  };
  next.onerror = event => {
    if (worker !== next) return;
    console.warn("Lecture des horaires interrompue", event.message);
    next.terminate();
    worker = undefined;
    startup = undefined;
    LOCAL_STATUS = {};
    const error = Error("Lecture des horaires interrompue");
    for (const p of pending.values()) p.reject(error);
    pending.clear();
    setState("error", error.message);
  };
  return next;
}

function rpc<T>(data: object, transfer: Transferable[] = []): Promise<T> {
  return new Promise((resolve, reject) => {
    const target = worker ??= createScheduleWorker();
    const id = ++seq;
    target.postMessage({ id, ...data }, transfer);
    pending.set(id, { resolve, reject });
  });
}

/** Après un déploiement, une page en cache peut encore pointer vers un fichier retiré. */
export async function reloadIfScheduleWorkerMissing(): Promise<boolean> {
  if (!STATIC_SITE) return false;
  try {
    const response = await fetch(scheduleWorkerUrl, { method: "HEAD", cache: "reload", signal: AbortSignal.timeout(5000) });
    if (response.status !== 404 && response.status !== 410 && !(response.ok && response.headers.get("content-type")?.startsWith("text/html"))) return false;
    const page = new URL(location.href);
    page.searchParams.set("maj", String(Date.now()));
    location.replace(page);
    return true;
  } catch {
    return false;
  }
}
export const localQuery = <T>(path: string): Promise<T> => rpc<T>({ method: "query", path });
let syncing: Promise<void> | undefined, retryAt = 0;
function prepareLocal(): Promise<void> {
  // Une reprise Android peut demander une synchronisation avant la fin du premier affichage.
  return startup ??= (async () => {
    LOCAL_STATUS = await rpc({ method: "status" });
    if (!STATIC_SITE && !LOCAL_STATUS.cts) {
      try { await importArchives(await nativeGtfs.cached()); }
      catch (e) { console.warn("Horaires Android en cache indisponibles", e); }
    }
  })().catch(e => { startup = undefined; throw e; });
}

export async function localInit(): Promise<void> {
  try { await prepareLocal(); }
  catch (error) {
    setState("error", error instanceof Error ? error.message : String(error));
    throw error;
  }
  if (Object.keys(LOCAL_STATUS).length) void syncLocal(false).catch(console.warn);
  else await syncLocal(false);
}

async function importArchives(available: Record<Source, Status>): Promise<string[]> {
  const errors: string[] = [];
  const previousCtsDate = LOCAL_STATUS.cts?.modified;
  let changed = false;
  for (const source of ["cts", "ter"] as Source[]) {
    const next = available[source], old = LOCAL_STATUS[source];
    if (next.error) errors.push(source.toUpperCase() + " : " + next.error);
    if (!next.revision) continue;
    try {
      if (old?.revision !== next.revision) {
        const r = source === "cts" && next.bundled ? { path: "/data/cts.zip" } : await Gtfs.read({ source, revision: next.revision });
        if (r.path) {
          const archiveUrl = next.bundled ? r.path : Capacitor.convertFileSrc(r.path);
          await rpc({ method: "save", source, value: next, archiveUrl });
        } else {
          const bytes = r.bytes ?? Uint8Array.from(atob(r.data ?? ""), c => c.charCodeAt(0));
          await rpc({ method: "save", source, value: { bytes, ...next } }, bytes.buffer instanceof ArrayBuffer ? [bytes.buffer] : []);
        }
        changed = true;
      } else if (next.checked !== old.checked || (next.modified && next.modified !== old.modified)) {
        await rpc({ method: "checked", source, checked: next.checked, modified: next.modified });
      }
    } catch (e) { errors.push(source.toUpperCase() + " : " + String(e)); }
  }
  LOCAL_STATUS = await rpc({ method: "status" });
  if (LOCAL_STATUS.cts?.modified !== previousCtsDate) window.dispatchEvent(new Event("kumm:gtfs-date"));
  if (changed) window.dispatchEvent(new Event("kumm:gtfs"));
  return errors;
}

/** Native verifies freshness per feed. Background errors leave the current schedule in service. */
export function syncLocal(manual = true): Promise<void> {
  if (syncing) return syncing;
  if (!manual && Date.now() < retryAt) return Promise.resolve();
  return syncing = (async () => {
    await prepareLocal();
    LOCAL_STATUS = await rpc({ method: "status" });
    if (!LOCAL_STATUS.cts) setState("loading");
    const errors = await importArchives(await Gtfs.sync({ manual }));
    if (errors.length) { retryAt = Date.now() + 60_000; throw Error(errors.join(" · ")); }
    retryAt = 0;
    if (LOCAL_STATE.phase !== "idle") setState("idle");

  })().catch(e => {
    if (!LOCAL_STATUS.cts) setState("error", String(e instanceof Error ? e.message : e));
    else if (LOCAL_STATE.phase !== "idle") setState("idle");
    throw e;
  })
    .finally(() => { syncing = undefined; });
}

// François SIROUX
