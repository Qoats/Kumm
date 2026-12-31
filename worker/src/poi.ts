/** Points d'intérêt (Vélhop, parkings relais) : sources ouvertes, résultat simplifié pour l'application. */
import type { Settings } from "./config";
import { fetchHttp, type CtsClient } from "./cts";
import { PR_SITES } from "./poi-data";

export interface PoiItem {
  id: string; name: string; lat: number; lon: number; info?: string; updatedAt?: number;
  source?: "cts" | "eurometropole" | "velhop";
  count?: [available: number, occupiedOrFreeDocks: number];
}

const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v.replace(",", ".")) : NaN;
  return Number.isFinite(n) ? n : null;
};
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const json = (r: { status: number; body: string }): unknown => { if (r.status !== 200) throw new Error("HTTP " + r.status); return JSON.parse(r.body); };

/** minuscules sans accents ni ponctuation */
export const norm = (s: string): string => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/* ---------- Vélhop : flux GBFS (stations + disponibilités) ---------- */
interface GbfsStations { data?: { stations?: Record<string, unknown>[] } }

export function mergeGbfs(info: unknown, status: unknown, now = Date.now()): PoiItem[] {
  const st = new Map<string, Record<string, unknown>>();
  for (const s of (status as GbfsStations | null)?.data?.stations ?? []) st.set(String(s["station_id"]), s);
  const out: PoiItem[] = [];
  for (const s of (info as GbfsStations)?.data?.stations ?? []) {
    const lat = num(s["lat"]), lon = num(s["lon"]);
    if (lat === null || lon === null) continue;
    const id = String(s["station_id"]), live = st.get(id);
    const reportedAt = live ? (num(live["last_reported"]) ?? 0) * 1000 : 0;
    const fresh = live && reportedAt >= now - 10 * 60_000;
    const bikes = fresh && live["is_renting"] !== false && live["is_renting"] !== 0 ? num(live["num_bikes_available"]) : null;
    const docks = fresh && live["is_returning"] !== false && live["is_returning"] !== 0 ? num(live["num_docks_available"]) : null;
    const parts: string[] = [];
    if (bikes !== null) parts.push(`${bikes} vélo${bikes > 1 ? "s" : ""} disponible${bikes > 1 ? "s" : ""}`);
    if (docks !== null) parts.push(`${docks} place${docks > 1 ? "s" : ""} libre${docks > 1 ? "s" : ""}`);
    out.push({
      id: "velhop-" + id, name: String(s["name"] ?? "Station Vélhop"), lat, lon,
      ...(bikes !== null && docks !== null ? { count: [bikes, docks] as [number, number] } : {}),
      ...(parts.length ? { info: parts.join(" · "), updatedAt: reportedAt, source: "velhop" as const } : {})
    });
  }
  return out;
}

/** Catalogue des stations (change rarement) : gardé 10 min en mémoire du relais. */
let bikeCatalog: { at: number; data: unknown } | undefined;
async function bikeStationInfo(s: Settings): Promise<unknown> {
  if (bikeCatalog && Date.now() - bikeCatalog.at < 10 * 60_000) return bikeCatalog.data;
  try {
    const data = json(await fetchHttp(s.velhopInfo, { "User-Agent": s.geoUserAgent, Accept: "application/json" }));
    if (!Array.isArray((data as GbfsStations)?.data?.stations)) throw Error("Catalogue Vélhop invalide");
    bikeCatalog = { at: Date.now(), data };
    return data;
  } catch (e) {
    if (bikeCatalog) return bikeCatalog.data;
    throw e;
  }
}

export async function velhop(s: Settings): Promise<PoiItem[]> {
  const headers = { "User-Agent": s.geoUserAgent, Accept: "application/json" };
  const [i, st] = await Promise.all([
    bikeStationInfo(s),
    fetchHttp(s.velhopStatus, headers).then(json).catch(() => null),
  ]);
  return mergeGbfs(i, st);
}

/* ---------- Parkings relais : liste fixe + occupation en direct ---------- */
/** Associe les enregistrements d'occupation (open data de l'Eurométropole) aux P+R par leur nom : places libres et total */
export function occupationOf(records: unknown): Map<string, { free: number; total: number }> {
  const out = new Map<string, { free: number; total: number }>();
  const list = isObj(records) && Array.isArray(records["results"]) ? (records["results"] as unknown[]) : Array.isArray(records) ? records : [];
  for (const r of list) {
    if (!isObj(r)) continue;
    const key = (re: RegExp) => Object.keys(r).find(k => re.test(k));
    const nk = key(/^(nom|name|libelle)$/i) ?? key(/nom|name|libell/i);
    const name = nk && typeof r[nk] === "string" ? norm(r[nk] as string) : "";
    const free = num(r[key(/libre|free|dispo/i) ?? ""]), total = num(r[key(/^total$|capac|max/i) ?? ""]);
    if (!name || free === null) continue;
    for (const p of PR_SITES) {
      const pn = norm(p.name);
      if (name.includes(pn) || (pn.length > 5 && pn.includes(name) && name.length > 4)) out.set(p.id, { free, total: total ?? p.capacity });
    }
  }
  return out;
}

/** Places libres de chaque P+R, en direct (open data de l'Eurométropole) */
export async function prOccupancy(s: Settings): Promise<Map<string, { free: number; total: number }>> {
  return occupationOf(json(await fetchHttp(s.occupationUrl, { "User-Agent": s.geoUserAgent, Accept: "application/json" })));
}

/** Occupation « CTS park-and-ride » : source principale quand elle répond (mêmes sites, mise à jour CTS). */
function ctsParkings(data: unknown, now: number): Map<string, Pick<PoiItem, "info" | "updatedAt" | "count" | "source">> {
  const live = new Map<string, Pick<PoiItem, "info" | "updatedAt" | "count" | "source">>();
  if (!isObj(data) || !Array.isArray(data["ParkAndRide"])) return live;
  for (const item of data["ParkAndRide"]) {
    if (!isObj(item) || typeof item["Designation"] !== "string") continue;
    const name = norm(item["Designation"]), occasional = name === "rotonde occasionnels";
    const site = PR_SITES.find(p => norm(p.name) === name || (occasional && p.id === "pr-rotonde"));
    const free = num(item["AvailableParkingSpots"]), total = num(item["TotalParkingSpots"]);
    const updatedAt = Date.parse(String(item["LastUpdate"] ?? ""));
    if (!site || !(updatedAt >= now - 5 * 60_000)) continue;
    if (item["Open"] === false) live.set(site.id, { info: "Fermé", updatedAt, source: "cts" });
    else if (free !== null && total !== null && free >= 0 && free <= total) {
      live.set(site.id, { info: `${free} places libres sur ${total}${occasional ? " · Stationnement occasionnel" : ""}`, updatedAt, count: [free, total - free], source: "cts" });
    }
  }
  return live;
}

/** Les 12 P+R avec leur occupation : CTS d'abord, complétée par l'open data de l'Eurométropole. */
export async function parkingsRelais(s: Settings, cts: CtsClient): Promise<PoiItem[]> {
  const now = Date.now();
  let live: Map<string, Pick<PoiItem, "info" | "updatedAt" | "count" | "source">> = new Map();
  if (s.live) {
    try {
      const r = await cts.fetchCts("cts/park-and-ride", "", s.root);
      if (r.status === 200) live = ctsParkings(JSON.parse(r.body), now);
    } catch { /* L'Eurométropole fournit aussi l'occupation des P+R. */ }
  }
  if (live.size < PR_SITES.length) {
    try {
      const fallback = await prOccupancy(s);
      for (const [id, { free, total }] of fallback) if (!live.has(id) && free >= 0 && free <= total) {
        live.set(id, { info: `${free} places libres sur ${total}`, updatedAt: Date.now(), count: [free, total - free], source: "eurometropole" });
      }
    } catch { /* Les emplacements restent disponibles. */ }
  }
  return PR_SITES.map(p => ({
    id: p.id, name: `P+R ${p.name}`, lat: p.lat, lon: p.lon,
    ...(live.get(p.id) ?? { info: `Capacité : ${p.capacity} places · Disponibilité inconnue` })
  }));
}
