/**
 * Carte sans réseau : les tuiles vectorielles de l'Eurométropole de Strasbourg, le style, les icônes et les polices sont livrés avec
 * l'appli (public/offline/map/, construit par scripts/build-map-pack.mjs ; données © OpenStreetMap, OpenFreeMap, © OpenMapTiles).
 * MapLibre lit les tuiles par un protocole « kumm:// » qui les extrait du paquet de tuiles (format KMP1, décrit dans le script).
 */
import { gunzipSync } from "fflate";
import type * as MapLibre from "maplibre-gl";

type ML = typeof MapLibre;
interface Pack { bytes: Uint8Array<ArrayBuffer>; view: DataView; count: number; dataStart: number }

let pack: Promise<Pack> | undefined;
let lib: Promise<ML> | undefined;

async function loadPack(): Promise<Pack> {
  const r = await fetch("/offline/map/tiles.kmp");
  if (!r.ok) throw new Error("paquet de carte indisponible");
  const bytes = new Uint8Array(await r.arrayBuffer());
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (String.fromCharCode(...bytes.subarray(0, 4)) !== "KMP1") throw new Error("paquet de carte invalide");
  const count = view.getUint32(4);
  return { bytes, view, count, dataStart: 16 + count * 12 };
}

/** Octets (gzip) de la tuile z/x/y, null si elle n'est pas dans le paquet (recherche dichotomique dans l'index trié) */
export function findTile(p: Pack, z: number, x: number, y: number): Uint8Array<ArrayBuffer> | null {
  const key = z * 2 ** 28 + x * 2 ** 14 + y;
  let lo = 0, hi = p.count - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1, at = 16 + mid * 12, k = p.view.getUint32(at);
    if (k === key) { const off = p.dataStart + p.view.getUint32(at + 4); return p.bytes.subarray(off, off + p.view.getUint32(at + 8)); }
    if (k < key) lo = mid + 1; else hi = mid - 1;
  }
  return null;
}

/** MapLibre, chargé à la demande, avec le protocole des tuiles locales et son travailleur */
export function loadMapLibre(): Promise<ML> {
  lib ??= (async () => {
    const [ml, worker] = await Promise.all([import("maplibre-gl"), import("maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url")]);
    await import("maplibre-gl/dist/maplibre-gl.css");
    ml.setWorkerUrl(worker.default);
    ml.addProtocol("kumm", async (params, { signal }) => {
      const m = /^kumm:\/\/(\d+)\/(\d+)\/(\d+)/.exec(params.url);
      if (!m) throw new Error("tuile invalide");
      const p = await (pack ??= loadPack());
      signal.throwIfAborted();
      const gz = findTile(p, +m[1], +m[2], +m[3]);
      if (!gz) return { data: new ArrayBuffer(0) };   // hors de la zone couverte : tuile vide
      if (typeof DecompressionStream !== "undefined") {
        const input = new Response(gz).body!;
        const stream = input.pipeThrough(new DecompressionStream("gzip"), { signal });
        return { data: await new Response(stream).arrayBuffer() };
      }
      const raw = gunzipSync(gz);
      return { data: raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer };
    });
    return ml;
  })();
  return lib;
}

/** Détails de rue réservés au zoom de quartier sur les écrans tactiles. */
const STREET_DETAILS = new Set([
  "road_minor_casing", "road_minor", "road_service_track_casing", "road_service_track",
  "road_area_pattern", "tunnel_minor", "tunnel_service_track", "tunnel_service_track_casing",
  "bridge_street", "bridge_street_casing", "bridge_service_track", "bridge_service_track_casing",
  "poi_transit", "highway_minor", "highway_path", "highway_name_other"
]);

const ROAD_SHIELDS = new Set(["highway-shield-non-us", "highway-shield-us-interstate", "road_shield_us", "highway_name_motorway"]);

export function withoutRoadShields<T extends { id: string }>(layers: T[]): T[] {
  return layers.filter(layer => !ROAD_SHIELDS.has(layer.id));
}

/** Style clair (« liberty ») ou sombre d'OpenFreeMap, branché sur les tuiles, icônes et polices livrées avec l'appli */
export async function offlineStyle(dark: boolean, mobile = false, retro = false): Promise<MapLibre.StyleSpecification> {
  const r = await fetch(`/offline/map/style-${dark ? "dark" : "liberty"}.json`);
  if (!r.ok) throw new Error("style de carte indisponible");
  const style: MapLibre.StyleSpecification = JSON.parse((await r.text()).replaceAll("__ORIGIN__", location.origin));
  style.layers = withoutRoadShields(style.layers);
  if (mobile) {
    for (const layer of style.layers) {
      // Le pont Leaflet transmet à MapLibre un niveau de zoom inférieur d'une unité.
      if (STREET_DETAILS.has(layer.id)) layer.minzoom = Math.max(layer.minzoom ?? 0, 14);
    }
  }
  if (retro) {
    const [ground, grass, forest, building, water] = dark
      ? ["#314c3b", "#39634b", "#305b44", "#6e7660", "#29616d"]
      : ["#e6dcaa", "#a9cf7d", "#8cb575", "#d0b77f", "#69b9c9"];
    const fills: Record<string, string> = { water, building, landcover_wood: forest, park: grass,
      landuse_park: grass, landcover_grass: grass, landuse_pitch: grass };
    for (const layer of style.layers) {
      if (layer.type === "background") layer.paint = { ...layer.paint, "background-color": ground };
      if (layer.type === "fill" && fills[layer.id]) layer.paint = { ...layer.paint, "fill-color": fills[layer.id] };
    }
  }
  return style;
}

// François SIROUX
