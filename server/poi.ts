/** Points d'intérêt (Vélhop, parkings relais) : sources ouvertes, résultat simplifié pour l'application. */
import { fetchCts, fetchRetry } from "./cts.js";
import type { CtsResult } from "./cts.js";
import { AUTH, CTS_COLLECTOR, CTS_LIVE, ROOT } from "./config.js";
import { GEO_USER_AGENT } from "./geo.js";
import { PR_SITES } from "./poi-data.js";

export const VELHOP_INFO = process.env.VELHOP_INFO ?? "https://gbfs.nextbike.net/maps/gbfs/v2/nextbike_ae/fr/station_information.json";
export const VELHOP_STATUS = process.env.VELHOP_STATUS ?? "https://gbfs.nextbike.net/maps/gbfs/v2/nextbike_ae/fr/station_status.json";
export const OCCUPATION = process.env.OCCUPATION_URL ?? "https://data.strasbourg.eu/api/explore/v2.1/catalog/datasets/occupation-parkings-temps-reel/records?limit=100";

export interface PoiItem {
  id: string; name: string; lat: number; lon: number; info?: string; updatedAt?: number;
  source?: "cts" | "eurometropole" | "velhop";
  count?: [available: number, occupiedOrFreeDocks: number];
}

const HEADERS = { "User-Agent": GEO_USER_AGENT, Accept: "application/json" };
const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v.replace(",", ".")) : NaN;
  return Number.isFinite(n) ? n : null;
};
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const json = (r: CtsResult): unknown => { if (r.status !== 200) throw new Error("HTTP " + r.status); return JSON.parse(r.body); };

/** minuscules sans accents ni ponctuation */
export const norm = (s: string): string => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/* ---------- Vélhop : flux GBFS (stations + disponibilités) ---------- */
interface GbfsStations { data?: { stations?: Record<string, unknown>[] } }

export function mergeGbfs(info: unknown, status: unknown): PoiItem[] {
  const st = new Map<string, Record<string, unknown>>();
  for (const s of (status as GbfsStations)?.data?.stations ?? []) st.set(String(s["station_id"]), s);
  const out: PoiItem[] = [];
  for (const s of (info as GbfsStations)?.data?.stations ?? []) {
    const lat = num(s["lat"]), lon = num(s["lon"]);
    if (lat === null || lon === null) continue;
    const id = String(s["station_id"]), live = st.get(id);
    const reportedAt = live ? (num(live["last_reported"]) ?? 0) * 1000 : 0;
    const fresh = live && reportedAt >= Date.now() - 10 * 60_000;
    const bikes = fresh && live["is_renting"] !== false ? num(live["num_bikes_available"]) : null;
    const docks = fresh && live["is_returning"] !== false ? num(live["num_docks_available"]) : null;
    const parts: string[] = [];
    if (bikes !== null) parts.push(`${bikes} vélo${bikes > 1 ? "s" : ""} disponible${bikes > 1 ? "s" : ""}`);
    if (docks !== null) parts.push(`${docks} place${docks > 1 ? "s" : ""} libre${docks > 1 ? "s" : ""}`);
    out.push({ id: "velhop-" + id, name: String(s["name"] ?? "Station Vélhop"), lat, lon,
      ...(bikes !== null && docks !== null ? { count: [bikes, docks] as [number, number] } : {}),
      ...(parts.length ? { info: parts.join(" · "), updatedAt: reportedAt, source: "velhop" } : {}) });
  }
  return out;
}

let bikeCatalog: { at: number; data: unknown } | undefined;
async function bikeStationInfo(): Promise<unknown> {
  if (CTS_COLLECTOR && bikeCatalog && Date.now() - bikeCatalog.at < 10 * 60_000) return bikeCatalog.data;
  try {
    const data = json(await fetchRetry(VELHOP_INFO, HEADERS));
    if (!Array.isArray((data as GbfsStations)?.data?.stations)) throw Error("Catalogue Vélhop invalide");
    bikeCatalog = { at: Date.now(), data };
    return data;
  } catch (e) {
    if (CTS_COLLECTOR && bikeCatalog) return bikeCatalog.data;
    throw e;
  }
}
export async function velhop(): Promise<PoiItem[]> {
  const [i, s] = await Promise.all([bikeStationInfo(), fetchRetry(VELHOP_STATUS, HEADERS).then(json).catch(() => null)]);
  return mergeGbfs(i, s);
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

export function applyOccupation(records: unknown): Map<string, string> {
  return new Map([...occupationOf(records)].map(([id, o]) => [id, `${o.free} places libres sur ${o.total}`]));
}

/** Places libres de chaque P+R, en direct */
export async function prOccupancy(): Promise<Map<string, { free: number; total: number }>> {
  return occupationOf(json(await fetchRetry(OCCUPATION, HEADERS)));
}

export async function parkingsRelais(): Promise<PoiItem[]> {
  if (prRequest) return prRequest;
  prRequest = loadParkings().finally(() => { prRequest = undefined; });
  return prRequest;
}

let prRequest: Promise<PoiItem[]> | undefined;
async function loadParkings(): Promise<PoiItem[]> {
  const live = new Map<string, Pick<PoiItem, "info" | "updatedAt" | "count" | "source">>();
  if (CTS_LIVE) {
    try {
      const data = json(await fetchCts(ROOT, AUTH, "cts/park-and-ride", ""));
      if (isObj(data) && Array.isArray(data["ParkAndRide"])) for (const item of data["ParkAndRide"]) {
        if (!isObj(item) || typeof item["Designation"] !== "string") continue;
        const name = norm(item["Designation"]), occasional = name === "rotonde occasionnels";
        const site = PR_SITES.find(p => norm(p.name) === name || (occasional && p.id === "pr-rotonde"));
        const free = num(item["AvailableParkingSpots"]), total = num(item["TotalParkingSpots"]);
        const updatedAt = Date.parse(String(item["LastUpdate"] ?? ""));
        if (!site || !(updatedAt >= Date.now() - 5 * 60_000)) continue;
        if (item["Open"] === false) live.set(site.id, { info: "Fermé", updatedAt, source: "cts" });
        else if (free !== null && total !== null && free >= 0 && free <= total) {
          live.set(site.id, { info: `${free} places libres sur ${total}${occasional ? " · Stationnement occasionnel" : ""}`, updatedAt, count: [free, total - free], source: "cts" });
        }
      }
    } catch { /* L'Eurométropole fournit aussi l'occupation des P+R. */ }
  }
  if (live.size < PR_SITES.length) {
    try {
      const fallback = await prOccupancy();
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

export const poiResult = (items: PoiItem[]): CtsResult => ({ status: 200, type: "application/json", body: JSON.stringify({ items }) });

// François SIROUX
