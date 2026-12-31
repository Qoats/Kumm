import { localPois } from "./local-services";
import { AUTONOMOUS, STATIC_SITE, localQuery } from "./local";
import { Capacitor } from "@capacitor/core";
import type { Departure, Poi, PoiKind, Stop } from "../../shared/types";
import type { SiriStopMonitoring, SiriStopPoints } from "../../shared/cts-api";
import { CONFIG, CTS_RELAY_URL, ONLINE_SERVICES, serviceUrl, url } from "./config";
import { parseCtsDepartures } from "./cts-departures";
import { relayFetch } from "./relay-auth";
import { kindOfStop } from "./data";
import { groupStops } from "./stop-catalog";
export { placeOnTramQuays } from "./stop-catalog";
import { TER_STATIONS } from "../../shared/ter";
import type { TerStation } from "../../shared/ter";
import type { TrainDeparture } from "../../shared/ter";
import { parseLineInfo } from "./lines";
import type { LineInfo } from "./lines";
import type { TrafficMsg } from "./data";

/** Dernières réponses brutes, affichées dans « Détails techniques » quand un arrêt reste vide */
export const debug: { last: unknown[]; info: unknown } = { last: [], info: null };

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** Serveur qui a répondu « trop de requêtes » (429) : plus aucun appel avant cette heure, pour ne pas aggraver la situation */
let pausedUntil = 0;

/* ---------- hors connexion : dernière réponse de chaque demande gardée sur le téléphone ----------
   Arrêts, lignes, infos trafic, et passages des 40 derniers arrêts consultés : sans réseau (tunnel, sous-sol), l'application
   affiche ces données, avec un bandeau qui dit de quand elles datent. */
export const OFFLINE: { on: boolean; at: number } = { on: false, at: 0 };
let offlineChanged: () => void = () => {};
export const onOfflineChange = (fn: () => void): void => { offlineChanged = fn; };
const PER_STOP = /^\/(stop-monitoring|gtfs\/departures|trains)\?/;
function remember(path: string, data: unknown): void {
  try {
    localStorage.setItem("off:" + path, JSON.stringify({ t: Date.now(), d: data }));
    if (PER_STOP.test(path)) {
      // au plus 40 arrêts gardés : les plus anciens sont oubliés
      const idx = (JSON.parse(localStorage.getItem("off:idx") ?? "[]") as string[]).filter(p => p !== path);
      idx.push(path);
      for (const old of idx.splice(0, Math.max(0, idx.length - 40))) localStorage.removeItem("off:" + old);
      localStorage.setItem("off:idx", JSON.stringify(idx));
    }
  } catch { /* stockage plein ou indisponible : pas de copie hors connexion */ }
}
function recall<T>(path: string): { t: number; d: T } | null {
  try { const v = localStorage.getItem("off:" + path); return v ? JSON.parse(v) as { t: number; d: T } : null; } catch { return null; }
}
function setOffline(on: boolean, at = 0): void {
  if (OFFLINE.on === on && (!on || OFFLINE.at === at)) return;
  OFFLINE.on = on; OFFLINE.at = on ? Math.min(at, OFFLINE.at || at) : 0;
  offlineChanged();
}

async function get<T>(path: string): Promise<T> {
  if (AUTONOMOUS) return localQuery<T>("/api" + path);
  try {
    const d = await getOnline<T>(path);
    remember(path, d); setOffline(false);
    return d;
  } catch (e) {
    // réseau absent ou serveur injoignable (pas une demande refusée) : dernière réponse connue, s'il y en a une
    if (e instanceof HttpError && e.status < 500) throw e;
    const c = recall<T>(path);
    if (!c) throw e;
    setOffline(true, c.t);
    return c.d;
  }
}

async function getOnline<T>(path: string): Promise<T> {
  if (Date.now() < pausedUntil) throw new HttpError(429, "Trop de requêtes : nouvel essai dans quelques secondes");
  let err: unknown;
  for (let i = 0; i < 2; i++) {            // 2 essais, 9 s maximum chacun
    const ctl = new AbortController();
    const to = setTimeout(() => ctl.abort(), 9000);
    try {
      const r = await fetch(CONFIG.CTS_BASE + path, { signal: ctl.signal });
      // version web privée : session expirée → page de connexion
      if (r.status === 401 && !Capacitor.isNativePlatform()) { location.href = "/connexion"; }
      if (r.status === 429) pausedUntil = Date.now() + Math.min(60, Number(r.headers.get("Retry-After")) || 30) * 1000;
      if (!r.ok) {
        const body = (await r.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 160);
        throw new HttpError(r.status, `CTS ${r.status}${body ? " : " + body : ""}`);
      }
      return (await r.json()) as T;
    } catch (e) {
      if (e instanceof HttpError && e.status < 500) throw e;   // inutile de réessayer une erreur 4xx
      err = e;
      await new Promise(res => setTimeout(res, 400));
    } finally {
      clearTimeout(to);
    }
  }
  throw err;
}

/**
 * Passages déjà chargés, réutilisés pendant 20 s : l'écran se redessine à chaque geste, et chaque redessin relançait
 * l'interrogation des 12 arrêts proches (et de tous leurs quais) ; quelques gestes suffisaient à dépasser la limite du serveur.
 * Deux demandes simultanées pour le même arrêt partagent aussi la même réponse.
 */
const DEPS_TTL = 20_000;
export function clearDepartureCache(): void { depsCache.clear(); }
export let lastCtsDepartureUpdate = 0;
const depsCache = new Map<string, { t: number; p: Promise<Departure[]>; dbg?: { last: unknown[]; info: unknown } }>();

export function nextDepartures(stop: Stop): Promise<Departure[]> {
  const c = depsCache.get(stop.id);
  if (c && Date.now() - c.t < DEPS_TTL) {
    if (c.dbg) { debug.last = c.dbg.last; debug.info = c.dbg.info; }
    return c.p;
  }
  const entry: { t: number; p: Promise<Departure[]>; dbg?: { last: unknown[]; info: unknown } } = { t: Date.now(), p: Promise.resolve([]) };
  entry.p = fetchDepartures(stop).then(
    r => { entry.dbg = { last: debug.last, info: debug.info }; return r; },
    e => { if (depsCache.get(stop.id) === entry) depsCache.delete(stop.id); throw e; }
  );
  depsCache.set(stop.id, entry);
  if (depsCache.size > 300) for (const [k, v] of depsCache) if (Date.now() - v.t > DEPS_TTL) depsCache.delete(k);
  return entry.p;
}

/** Prochains passages à un arrêt : on essaie le code de l'arrêt, puis ceux de ses quais, jusqu'à obtenir des passages */
async function fetchDepartures(stop: Stop): Promise<Departure[]> {

  const candidates = [...new Set(stop.refs ?? [stop.id])];
  const ctsRefs = stop.ctsRefs?.filter(ref => /^[A-Za-z0-9_.-]{1,60}$/.test(ref)) ?? [];
  const onlineCts = AUTONOMOUS && CTS_RELAY_URL && ctsRefs.length && navigator.onLine
    ? fetchCtsDepartures(ctsRefs)
    : null;
  const map: Record<string, Departure> = {};
  debug.last = [];
  debug.info = { id: stop.id, name: stop.name, lines: stop.lines, kind: kindOfStop(stop), essais: candidates };
  let answered = false, lastError: unknown = null;
  if (stop.sncf) {
    // trains : une ligne « TER » par destination (le tableau détaillé de la fiche utilise TRAINS)
    try {
      for (const t of await nextTrains(stop.sncf)) if (!t.cancelled) (map["TER|" + t.dest] ??= { line: "TER", dest: t.dest, times: [] }).times.push(t.t);
      answered = true;
    } catch (e) { lastError = e; debug.last.push({ gare: stop.sncf, error: e instanceof Error ? e.message : String(e) }); }
  }
  const realTime = await onlineCts;
  if (realTime && navigator.onLine) return [...Object.values(map), ...realTime];
  for (const ref of candidates) {
    try {
      const j = await get<SiriStopMonitoring>((CONFIG.CTS_REALTIME ? "/stop-monitoring" : "/gtfs/departures") + "?MonitoringRef=" + encodeURIComponent(ref));
      answered = true;
      let n = 0;
      for (const dl of j.ServiceDelivery?.StopMonitoringDelivery ?? []) {
        for (const v of dl.MonitoredStopVisit ?? []) {
          const m = v.MonitoredVehicleJourney ?? {};
          const c = m.MonitoredCall ?? {};
          const line = m.PublishedLineName ?? m.LineRef ?? "?";
          const dest = m.DestinationName ?? "";
          const t = Date.parse(c.ExpectedDepartureTime ?? c.AimedDepartureTime ?? c.ExpectedArrivalTime ?? c.AimedArrivalTime ?? "");
          if (isNaN(t)) continue;
          const d = (map[line + "|" + dest] ??= { line, dest, times: [] });
          if (/cancel/i.test(c.DepartureStatus ?? "") || /cancel/i.test(c.ArrivalStatus ?? "")) (d.cancelled ??= []).push(t);   // supprimé
          else d.times.push(t);
          n++;
        }
      }
      debug.last.push({ ref, passages: n, reponse: n ? undefined : j });
      if (n > 0) break;
    } catch (e) {
      debug.last.push({ ref, error: e instanceof Error ? e.message : String(e) });
      lastError = e;
      // le serveur n'arrive pas à joindre la CTS : inutile d'essayer les autres codes
      if (e instanceof HttpError && (e.status === 502 || e.status === 503)) break;
    }
  }
  // aucune réponse du serveur (redémarrage, réseau coupé) : erreur, pour garder à l'écran les derniers horaires connus
  // plutôt que d'afficher « Aucun passage »
  if (!answered && lastError) throw lastError;
  const out = Object.values(map);
  out.forEach(d => d.times.sort((a, b) => a - b));
  return out;
}

async function fetchCtsDepartures(refs: string[]): Promise<Departure[] | null> {
  const params = new URLSearchParams(refs.map(ref => ["MonitoringRef", ref]));
  try {
    const response = await relayFetch(CTS_RELAY_URL + "/api/cts/departures?" + params, {
      cache: "no-store",
      credentials: "omit",
      signal: AbortSignal.timeout(3500)
    });
    if (!response.ok) return null;
    const departures = parseCtsDepartures(await response.json(), Date.now());
    for (const departure of departures ?? []) {
      lastCtsDepartureUpdate = Math.max(lastCtsDepartureUpdate, departure.ctsUpdatedAt ?? 0);
    }
    return departures;
  } catch {
    return null;
  }
}

async function serviceJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await relayFetch(serviceUrl(path), { signal: AbortSignal.timeout(5000), ...init });
  if (!response.ok) throw new HttpError(response.status, "HTTP " + response.status);
  return response.json();
}

export async function loadStops(): Promise<Stop[]> {
  // gares TER suivies par le serveur (tout le Grand Est) ; sans réponse, celles connues de l'application
  const [j, ter] = await Promise.all([get<SiriStopPoints>(CONFIG.CTS_REALTIME ? "/stoppoints-discovery" : "/gtfs/stops").catch(e => {
    if (CONFIG.CTS_REALTIME || e instanceof HttpError && e.status === 401) throw e;
    return { StopPointsDelivery: {} } as SiriStopPoints;
  }),
    get<{ items?: TerStation[] }>("/ter-stations").then(x => x.items?.length ? x.items : TER_STATIONS, () => TER_STATIONS)]);
  return groupStops(j, ter);
}

/** Passage prévu (horaires théoriques de la CTS) */
export interface PlannedDeparture { line: string; dest: string; t: number }

/** Quai d'un arrêt CTS au format des horaires ouverts (« HOFER_13 ») : Transitous renvoie alors tous les quais de l'arrêt */
export const quayOf = (stop: Stop): string | undefined => [stop.id, ...(stop.refs ?? [])].find(r => /^[A-Z0-9]{2,12}_[0-9A-Z]{1,4}$/i.test(r));

/** Horaires prévus à un arrêt à partir d'une date et d'une heure (jusqu'à 80 passages) */
export async function plannedDepartures(stop: Stop, at: number): Promise<PlannedDeparture[]> {
  if (AUTONOMOUS && stop.sncf && !quayOf(stop)) {
    const j = await localQuery<{ trains: TrainDeparture[] }>(`/api/trains?gare=${encodeURIComponent(stop.sncf)}&at=${at}`);
    return j.trains.map(t => ({ line: "TER", dest: t.dest, t: t.t }));
  }
  const q = quayOf(stop);
  if (!q) throw new Error("Horaires prévus indisponibles pour cet arrêt");
  const path = `/geo/stoptimes?stop=${encodeURIComponent(q)}&time=${encodeURIComponent(new Date(at).toISOString())}`;
  const r = AUTONOMOUS ? new Response(JSON.stringify(await localQuery(path))) : await fetch(url(path));
  if (!r.ok) throw new Error("Horaires prévus indisponibles pour le moment");
  const j = (await r.json()) as { stopTimes?: { routeShortName?: string; headsign?: string; place?: { departure?: string; scheduledDeparture?: string }; cancelled?: boolean }[] };
  return (j.stopTimes ?? []).filter(x => !x.cancelled && x.routeShortName && x.place)
    .map(x => ({ line: x.routeShortName!, dest: x.headsign ?? "", t: Date.parse(x.place!.scheduledDeparture ?? x.place!.departure ?? "") }))
    .filter(x => Number.isFinite(x.t));
}

/** Derniers départs de trains connus de chaque gare (code UIC), pour le tableau des départs de sa fiche */
export const TRAINS: Record<string, TrainDeparture[]> = {};

/** Départs des trains d'une gare (horaires SNCF recalés en temps réel par le serveur) */
export async function nextTrains(uic: string): Promise<TrainDeparture[]> {
  const j = await get<{ trains: TrainDeparture[] }>("/trains?gare=" + encodeURIComponent(uic));
  TRAINS[uic] = j.trains;
  return j.trains;
}

/** Parcours d'une ligne (arrêts dans l'ordre) : le principal de chaque sens, puis les variantes fréquentes */
export interface LineRoute { dest: string; from: string; codes: string[]; names: string[]; share: number; extra?: LineRoute[] }
export const LINE_ROUTES: Record<string, { main: LineRoute[]; other: LineRoute[]; at: number; failed?: boolean }> = {};
const lineRouteLoading = new Set<string>();

/** Charge le parcours d'une ligne s'il n'est pas déjà là (ou s'il date de plus de 10 min) ; appelle done une fois reçu */
export function ensureLineRoute(line: string, done: () => void): void {
  const r = LINE_ROUTES[line];
  if ((r && Date.now() - r.at < (r.failed ? 30_000 : 600_000)) || lineRouteLoading.has(line)) return;
  lineRouteLoading.add(line);
  get<{ main: LineRoute[]; other: LineRoute[] }>("/line-route?line=" + encodeURIComponent(line))
    .then(j => { LINE_ROUTES[line] = { ...j, at: Date.now() }; }, () => { LINE_ROUTES[line] = { main: [], other: [], at: Date.now(), failed: true }; })
    .finally(() => { lineRouteLoading.delete(line); done(); });
}

/** Ponctualité observée (temps réel comparé aux horaires prévus), sur 30 jours */
export interface Punct { n: number; avg: number; late: number; early: number; onTime: number }
export interface NetStats { since: string | null; days: number; lines: (Punct & { line: string })[] }
export interface LineStats { since: string | null; days: number; line: string; all: Punct; byDay: Record<string, Punct>; byBand: Record<string, Punct> }
/** clé "" : tout le réseau ; sinon le nom de la ligne */
export const STATS: Record<string, { at: number; v?: NetStats | LineStats; failed?: boolean }> = {};
const statsLoading = new Set<string>();
export function ensureStats(line: string, done: () => void): void {
  if (!ONLINE_SERVICES || !navigator.onLine) return;
  const r = STATS[line];
  if ((r && Date.now() - r.at < (r.failed ? 30_000 : 300_000)) || statsLoading.has(line)) return;
  statsLoading.add(line);
  serviceJson<NetStats | LineStats>("/api/stats" + (line ? "?line=" + encodeURIComponent(line) : ""))
    .then(v => { STATS[line] = { at: Date.now(), v }; }, () => { STATS[line] = { at: Date.now(), failed: true }; })
    .finally(() => { statsLoading.delete(line); done(); });
}

/** Mode de chaque quai (« 319A » → « tram », « bus » ou « bus+tram »), d'après les passages en temps réel */
/** Lignes de chaque quai (« 527C » → ["B", "C", "F"]), apprises par le serveur au fil des passages */
export async function loadQuayLines(): Promise<Record<string, string[]>> {
  return get<Record<string, string[]>>("/quay-lines");
}

export async function loadQuayModes(): Promise<Record<string, string>> {
  return get<Record<string, string>>("/quay-modes");
}

/** Mode (tram, bus, TER) et nom public de chaque ligne, d'après lines-discovery */
export async function loadLineInfo(): Promise<LineInfo> {
  return parseLineInfo(await get<unknown>(CONFIG.CTS_REALTIME ? "/lines-discovery" : "/gtfs/lines"));
}

/** Infos trafic en cours (incidents et travaux), déjà en texte brut */
export async function loadMessages(): Promise<TrafficMsg[]> {
  const data = await serviceJson<{ items?: TrafficMsg[]; available?: boolean }>("/api/messages");
  if (data.available === false || !Array.isArray(data.items)) throw Error("Flux trafic indisponible");
  return data.items;
}

/** Stations Vélhop et parkings relais : sources ouvertes, relayées par notre serveur */
export async function loadPois(previous: Poi[] = []): Promise<Poi[]> {
  const local = AUTONOMOUS ? await localPois(!STATIC_SITE && !ONLINE_SERVICES) : [];
  const out = new Map(local.filter(p => ONLINE_SERVICES || !STATIC_SITE || p.kind !== "velhop").map(p => [p.id, p]));
  for (const p of previous) if (!out.has(p.id)) out.set(p.id, { ...p, info: p.kind === "pr" ? "Disponibilité inconnue" : undefined, updatedAt: undefined });
  if (!ONLINE_SERVICES || !navigator.onLine) return [...out.values()];
  const sources: { path: string; kind: PoiKind }[] = [{ path: "/poi/pr", kind: "pr" }, { path: "/poi/velhop", kind: "velhop" }];
  await Promise.all(sources.map(async s => {
    try {
      const j = await serviceJson<{ items?: Omit<Poi, "kind" | "x" | "y">[] }>(s.path);
      for (const p of j.items ?? []) out.set(p.id, { ...p, kind: s.kind, x: 0, y: 0 });
    } catch (e) {
      console.warn("Catégorie indisponible :", s.path, e);
    }
  }));
  return [...out.values()];
}

/** Prévision d'une station Vélhop (vélos) ou d'un parking relais (places libres) : maintenant, puis toutes les 30 min pendant 4 h */
export interface BikePoint { t: number; bikes: number; docks: number; empty: number; sure: boolean }
export const FORECASTS: Record<string, { at: number; points?: BikePoint[]; failed?: boolean }> = {};
const forecastLoading = new Set<string>();
export function ensureForecast(id: string, done: () => void): void {
  if (!ONLINE_SERVICES || !navigator.onLine) return;
  const r = FORECASTS[id];
  if ((r && Date.now() - r.at < (r.failed ? 60_000 : 300_000)) || forecastLoading.has(id)) return;
  forecastLoading.add(id);
  const pr = id.startsWith("pr-");
  serviceJson<{ points: (BikePoint & { free: number; total: number; full: number })[] }>((pr ? "/poi/pr-forecast?id=" : "/poi/velhop-forecast?id=") + encodeURIComponent(id))
    .then(j => {
      // parking relais : places libres à la place des vélos, « complet » à la place de « vide »
      FORECASTS[id] = { at: Date.now(), points: pr ? j.points.map(x => ({ t: x.t, bikes: x.free, docks: x.total - x.free, empty: x.full, sure: x.sure })) : j.points };
    })
    .catch(() => { FORECASTS[id] = { at: Date.now(), failed: true }; })
    .finally(() => { forecastLoading.delete(id); done(); });
}

/* ---------- signalements des voyageurs (worker/src/reports.ts) ---------- */
export interface Report { kind: string; since: number; n: number; mine: boolean; shown: boolean }
/** Identifiant de cet appareil, tiré au hasard (aucune donnée personnelle) : un appareil ne compte qu'une fois par signalement */
function deviceId(): string {
  try {
    let d = localStorage.getItem("did");
    if (!d) { d = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, "0")).join(""); localStorage.setItem("did", d); }
    return d;
  } catch { return ""; }
}
export const REPORTS: Record<string, { at: number; items: Report[] }> = {};
const reportsLoading = new Set<string>();
export function ensureReports(stop: string, done: () => void, force = false): void {
  if (AUTONOMOUS) return;
  const r = REPORTS[stop];
  if ((!force && r && Date.now() - r.at < 60_000) || reportsLoading.has(stop)) return;
  reportsLoading.add(stop);
  fetch(url(`/api/reports?stop=${encodeURIComponent(stop)}`), { headers: { "X-Kumm-Device": deviceId() }, cache: "no-store" })
    .then(x => (x.ok ? x.json() : Promise.reject(new Error("HTTP " + x.status))))
    .then((j: { items?: Report[] }) => { REPORTS[stop] = { at: Date.now(), items: j.items ?? [] }; })
    .catch(() => { REPORTS[stop] ??= { at: Date.now(), items: [] }; })
    .finally(() => { reportsLoading.delete(stop); done(); });
}
/** Nouveau signalement, ou réponse à un signalement (« toujours vrai » : yes, « c'est réglé » : no) */
export async function sendReport(stop: string, kind: string, vote?: "yes" | "no"): Promise<string> {
  if (AUTONOMOUS) throw Error("Bientôt disponible");
  const r = await fetch(url("/api/report"), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ stop, kind, device: deviceId(), ...(vote ? { vote } : {}) }) });
  const j = (await r.json().catch(() => ({}))) as { message?: string };
  if (!r.ok) throw new Error(j.message ?? "Envoi impossible");
  return j.message ?? "Merci";
}

// François SIROUX
