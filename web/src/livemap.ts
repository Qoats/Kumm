import * as L from "leaflet";
import "leaflet/dist/leaflet.css";
import type { GeoJSONSource, Map as VectorMap } from "maplibre-gl";
import { CENTER, isHub, kindOfStop } from "./data";
import { KINDS } from "./kinds";
import type { Layer } from "./kinds";
import { markerIcon } from "./markers";
import { makeBaseLayer, usesTouchMap, wantsDarkMap } from "./tiles";
import { RetroIsland, islandBounds, onIsland } from "./retro-island";
import { AUTONOMOUS, LOCAL_STATUS } from "./local";
import { STOP_LAYERS, STOP_SOURCE, stopFeatures, stopFilters } from "./map-stops";
import { POIS, S, STOPS, USER, render, stopById, toast } from "./store";
import { stopKey } from "./network";
import { COLORS, lineLabel, lineText } from "./data";
import { esc } from "./util";
import { VEHICLES, followInfo, refreshVehicles, serverNow, shownPath, shownProgress, vehicleHeading, vehicleKind, vehiclePos, vehiclePosAlong } from "./vehicles";
import { followStops } from "./views";
import type { Vehicle } from "./vehicles";

/**
 * Vraie carte (OpenStreetMap) pour l'écran « À proximité ».
 * La carte est créée une seule fois et déplacée dans la page à chaque affichage :
 * le zoom et la position sont conservés quand l'écran se redessine.
 */
let host: HTMLDivElement | null = null;
let map: L.Map | null = null;
let markers: L.LayerGroup | null = null;
let vehLayer: L.LayerGroup | null = null;
const vehMarkers = new Map<string, L.Marker>();
let followAnchor: L.Point | undefined;
let followPin: HTMLDivElement | undefined;
let followViewPoint: L.LatLng | undefined;
let followZoomPoint: L.LatLng | undefined;
let followJump: typeof S.follow = null;
let followFrame = 0;
let followMotion: { follow: NonNullable<typeof S.follow>; zoom: number; at: number; center: L.Point; velocity: L.Point } | undefined;
let vehTimer = 0;
let me: L.Marker | null = null;
let lastKey = "";
let lastUser = "";
let centered = false;
let watcher: ResizeObserver | null = null;

let base: L.Layer | null = null;
let baseDark: boolean | null = null;
let island: RetroIsland | null = null;
let baseRetro: boolean | null = null;
let vectorStops: VectorMap | null = null;
let vectorDataDirty = true, vectorFilterKey = "";
let pendingStop: { id: string; name: string } | undefined;
let tileErrors = 0, tilesLoaded = false, note: HTMLDivElement | null = null;

function currentFollow(): NonNullable<typeof S.follow> | null {
  const f = S.follow;
  return f && !f.paused && f !== followJump ? f : null;
}

function configureZoom(m: L.Map, retro = S.prefs.retroMap): void {
  const direct = retro || Boolean(currentFollow());
  m.options.zoomAnimation = !direct;
  m.options.zoomAnimationThreshold = direct ? 0 : 4;
}

const islandPadding = { paddingTopLeft: L.point(28, 132), paddingBottomRight: L.point(58, 135) };

function mapHome(): L.LatLngTuple {
  const place = S.locOn && (!S.prefs.retroMap || onIsland(USER.lat, USER.lon)) ? USER : CENTER;
  return [place.lat, place.lon];
}

function limitZoom(m: L.Map): void {
  if (!S.prefs.retroMap) { m.setMinZoom(0); return; }
  const size = m.getSize();
  const padding = islandPadding.paddingTopLeft.add(islandPadding.paddingBottomRight);
  const zoom = size.x > padding.x && size.y > padding.y ? m.getBoundsZoom(islandBounds, false, padding) : 9;
  m.setMinZoom(Math.max(9, Math.min(12, zoom)));
}

/** Fond de carte clair ou sombre selon le thème ; le remplace à chaud si le thème change */
function useBaseLayer(m: L.Map): void {
  const dark = wantsDarkMap();
  const retro = S.prefs.retroMap;
  if (base && baseDark === dark && baseRetro === retro) return;
  // En rétro, le masque et les tuiles changent d'échelle ensemble, y compris au pincement.
  configureZoom(m, retro);
  m.getContainer().classList.toggle("retro-map", retro);
  m.getContainer().classList.toggle("retro-night", dark);
  if (retro) {
    island ??= new RetroIsland(mapHome);
    if (!m.hasLayer(island)) island.addTo(m);
  } else island?.remove();
  limitZoom(m);
  if (base) m.removeLayer(base);
  vectorStops = null; lastKey = "";
  base = makeBaseLayer(dark, vector => {
    vectorStops = vector;
    vectorDataDirty = true; vectorFilterKey = ""; lastKey = "";
    if (S.tab === "nearby") render();
  }, retro);
  baseDark = dark;
  baseRetro = retro;
  tileErrors = 0; tilesLoaded = false;
  base.on("tileload", () => { tilesLoaded = true; note?.remove(); note = null; });
  base.on("tileerror", () => {
    tileErrors++;
    if (!tilesLoaded && tileErrors >= 3 && !note && host) {
      note = document.createElement("div");
      note.className = "lm-note";
      note.textContent = AUTONOMOUS
        ? "Fond de carte indisponible hors connexion. Les arrêts et les véhicules restent affichés."
        : "Fond de carte indisponible : le serveur n'arrive pas à joindre OpenStreetMap. Les arrêts restent affichés.";
      host.appendChild(note);
    }
  });
  base.addTo(m);
  (base as L.GridLayer).bringToBack?.();
}

/* Niveaux de détail (comme un plan en ligne) : de près des icônes, plus loin de simples points dessinés sur un seul canevas
   (beaucoup plus léger que des centaines d'éléments de page), de très loin seulement les stations de tram et les P+R. */
const ICON_ZOOM = 16, DOT_ZOOM = 14;
const MAX_ICONS = 160, MAX_DOTS = 2500;
let dots: L.Canvas | null = null;
const shown = new Map<string, L.Layer>();
let shownMode = "";
let markersDirty = false;
let zooming = false;
let dragging = false;
/* Glissement des véhicules suspendu un instant quand la carte change d'échelle : sinon ils traverseraient l'écran
   depuis leur ancienne place */
let glideTimer = 0;
function freezeGlide(): void {
  map?.getContainer().classList.add("vfreeze");
  window.clearTimeout(glideTimer);
  glideTimer = window.setTimeout(() => map?.getContainer().classList.remove("vfreeze"), 1200);
}

const icon = (kind: Layer, size: number): L.DivIcon =>
  L.divIcon({ html: markerIcon(kind, size), className: "lm-icon", iconSize: [size, size], iconAnchor: [size / 2, size / 2] });

function create(): void {
  host = document.createElement("div");
  host.id = "livemap";
  // Important : le style doit être posé avant L.map(). Un élément pas encore dans la page n'a aucun style calculé :
  // Leaflet lui imposerait « position: relative » et la carte se retrouverait avec une hauteur de 0.
  host.style.cssText = "position:absolute;left:0;top:0;width:100%;height:100%;z-index:0";
  const m = map = L.map(host, { zoomControl: false, attributionControl: false, bounceAtZoomLimits: false }).setView(mapHome(), 16);
  useBaseLayer(map);
  markers = L.layerGroup().addTo(map);
  vehLayer = L.layerGroup().addTo(map);
  dots = L.canvas({ padding: 0.3 });
  // pendant l'animation du zoom, on ne déplace pas les véhicules (sinon saccades)
  // les véhicules glissent d'une position à la suivante (style .vm) ; pas pendant un zoom, où ils sont replacés d'un coup
  map.on("zoomstart", () => {
    if (!zooming) followZoomPoint = currentFollow() ? followViewPoint : undefined;
    zooming = true;
    freezeGlide();
  });
  map.on("viewreset", freezeGlide);
  // l'utilisateur déplace la carte : le suivi se met en pause (bouton « Suivre de nouveau » dans le panneau)
  map.on("dragstart", () => {
    dragging = true;
    if (S.follow && !S.follow.paused) {
      S.follow.paused = true;
      configureZoom(m);
      syncFollowPin();
      render();
    }
  });
  map.on("dragend", () => { dragging = false; });
  m.on("zoom zoomend", () => {
    if (!followAnchor || !followZoomPoint || !currentFollow()) return;
    const offset = m.latLngToContainerPoint(followZoomPoint).subtract(followAnchor);
    if (offset.x || offset.y) m.panBy(offset, { animate: false, noMoveStart: true });
  });
  map.on("zoomend", () => {
    zooming = false;
    followZoomPoint = undefined;
    freezeGlide();
  });
  me = L.marker([USER.lat, USER.lon], {
    icon: L.divIcon({ html: '<div class="me-dot"></div>', className: "lm-icon", iconSize: [22, 22], iconAnchor: [11, 11] }),
    interactive: false, keyboard: false, zIndexOffset: 1000, title: "Position actuelle"
  });
  map.on("moveend", sync);
  m.on("move", () => rememberFollowPoint(m));
  m.on("resize", () => limitZoom(m));
  m.on("moveend", () => {
    if (S.prefs.retroMap && (!S.follow || S.follow.paused) && S.tab === "nearby") island?.returnIfFar(m);
  });
  followPin = document.createElement("div");
  followPin.className = "map-follow-pin vfollow";
  followPin.hidden = true;
  followPin.setAttribute("aria-hidden", "true");
  m.getContainer().appendChild(followPin);
  map.on("click", e => {
    if (!vectorStops || (baseRetro && !onIsland(e.latlng.lat, e.latlng.lng))) return;
    const pt = vectorStops.project([e.latlng.lng, e.latlng.lat]);
    const hit = vectorStops.queryRenderedFeatures([[pt.x - 5, pt.y - 5], [pt.x + 5, pt.y + 5]], { layers: STOP_LAYERS })[0];
    if (hit) openVectorStop({ id: String(hit.properties.id), name: String(hit.properties.name) });
  });
  // pour inspecter la carte dans la console du navigateur (comme __kumm.STOPS)
  (window as unknown as { __kummMap?: L.Map; __kummVeh?: unknown }).__kummMap = map;
  (window as unknown as { __kummVeh?: unknown }).__kummVeh = VEHICLES;
  (window as unknown as { __kummVehPath?: unknown; __kummVehF?: unknown }).__kummVehPath = shownPath;
  (window as unknown as { __kummVehF?: unknown }).__kummVehF = shownProgress;
}

/** Positions des arrêts modifiées (repères recentrés) : tous les repères sont recréés au prochain affichage */
export function refreshMarkers(): void {
  markersDirty = true; lastKey = ""; vectorDataDirty = true;
  sync();
  if (pendingStop && S.tab === "nearby" && !S.overlay) openVectorStop(pendingStop);
  else pendingStop = undefined;
}

function openVectorStop(point: { id: string; name: string }): void {
  const stop = stopById(point.id) ?? STOPS.find(s => stopKey(s.name) === stopKey(point.name));
  if (stop) { pendingStop = undefined; S.overlay = { k: "stop", id: stop.id }; render(); }
  else if (vectorDataDirty) { pendingStop = point; toast("Préparation de la fiche de l’arrêt…"); }
}

function syncVectorStops(vector: VectorMap): void {
  if (vectorDataDirty && LOCAL_STATUS.cts && STOPS.some(s => !s.sncf)) {
    vectorDataDirty = false;
    const source = vector.getSource<GeoJSONSource>(STOP_SOURCE);
    void source?.setData(stopFeatures(STOPS)).catch(console.warn);
  }
  const active = (["tram", "bus", "ter"] as const).filter(k => S.layers[k] && (S.filter === "all" || S.filter === k));
  const hubs = S.layers.tram || S.layers.bus || S.layers.ter;
  const key = `${active.join(",")}|${hubs}`;
  if (key === vectorFilterKey) return;
  vectorFilterKey = key;
  stopFilters(active, hubs).forEach((filter, i) => vector.setFilter(STOP_LAYERS[i], filter));
}

/** Affiche seulement les repères visibles à l'écran (la liste complète compte des milliers d'arrêts) ;
   ne crée ou ne retire que ce qui change, au lieu de tout redessiner à chaque déplacement */
function sync(): void {
  if (!map || !markers || !dots || zooming || dragging) return;
  if (markersDirty) {
    markers.clearLayers(); shown.clear(); markersDirty = false;
  }
  if (vectorStops) syncVectorStops(vectorStops);
  const currentMap = map;
  const z = map.getZoom();
  const mode = z >= ICON_ZOOM ? "icons" : z >= DOT_ZOOM ? "dots" : "far";
  const b = map.getBounds().pad(mode === "icons" ? 0.25 : 0.1);
  const key = [b.getSouth().toFixed(4), b.getWest().toFixed(4), b.getNorth().toFixed(4), b.getEast().toFixed(4), mode, S.filter,
    Object.values(S.layers).map(v => (v ? 1 : 0)).join(""), STOPS.length, POIS.length].join("|");
  if (key === lastKey) return;
  lastKey = key;
  if (mode !== shownMode) { markers.clearLayers(); shown.clear(); shownMode = mode; }

  const want = new Map<string, () => L.Layer>();
  const max = mode === "icons" ? MAX_ICONS : MAX_DOTS;
  const cellSize = mode !== "icons" && usesTouchMap() ? (mode === "far" ? 24 : 16) : 0;
  const cells = new Map<string, { id: string; priority: number }>();
  const place = (id: string, lat: number, lon: number, kind: Layer, title: string, open: () => void, priority: number): void => {
    if (baseRetro && !onIsland(lat, lon)) return;
    if (cellSize) {
      const pt = currentMap.project([lat, lon], z);
      const key = `${Math.floor(pt.x / cellSize)},${Math.floor(pt.y / cellSize)}`;
      const old = cells.get(key);
      if (old && old.priority >= priority) return;
      if (old) want.delete(old.id);
      else if (want.size >= max) return;
      cells.set(key, { id, priority });
    } else if (want.size >= max) return;
    want.set(id, () => {
      const layer = mode === "icons"
        ? L.marker([lat, lon], { icon: icon(kind, 30), title, keyboard: false })
        : L.circleMarker([lat, lon], { renderer: dots!, radius: mode === "far" ? 4 : 5, color: "#fff", weight: 1.5, fillColor: KINDS[kind].color, fillOpacity: 1, bubblingMouseEvents: false });
      return layer.on("click", open);
    });
  };
  for (const s of vectorStops ? [] : STOPS) {
    if (!b.contains([s.lat, s.lon])) continue;
    const k = kindOfStop(s);
    const hub = isHub(s);
    if (hub) {
      // pôle d'échanges : visible dès que les trams, les bus ou les gares sont affichés, même de loin
      if (!S.layers.tram && !S.layers.bus && !S.layers.ter) continue;
    } else {
      if (!S.layers[k] || (S.filter !== "all" && S.filter !== k)) continue;
      if (mode === "far" && k !== "tram" && k !== "ter") continue;   // de loin : stations de tram et gares seulement
    }
    const priority = hub || k === "ter" ? 3 : k === "tram" ? 2 : 1;
    place("s:" + s.id, s.lat, s.lon, k, `${hub ? "Gare" : KINDS[k].label} · ${s.name}`, () => { S.overlay = { k: "stop", id: s.id }; render(); }, priority);
  }
  for (const p of POIS) {
    if (!S.layers[p.kind] || (mode === "far" && p.kind !== "pr") || !b.contains([p.lat, p.lon])) continue;
    place("p:" + p.id, p.lat, p.lon, p.kind, `${KINDS[p.kind].label} · ${p.name}`, () => { S.overlay = { k: "poi", id: p.id }; render(); }, p.kind === "pr" ? 3 : 1);
  }
  for (const [id, layer] of shown) if (!want.has(id)) { markers.removeLayer(layer); shown.delete(id); }
  for (const [id, make] of want) if (!shown.has(id)) { const l = make(); l.addTo(markers); shown.set(id, l); }
}

export function mountLiveMap(slot: HTMLElement): void {
  if (!host || !map || !me) create();
  const h = host as HTMLDivElement, m = map as L.Map;
  useBaseLayer(m);
  slot.appendChild(h);
  m.invalidateSize();
  configureZoom(m);
  syncFollowPin();
  if (baseRetro) island?.refresh(m);
  // la taille de la zone peut encore changer après l'affichage (mise en page, rotation de l'écran…)
  if (typeof ResizeObserver !== "undefined") {
    watcher?.disconnect();
    watcher = new ResizeObserver(() => m.invalidateSize());
    watcher.observe(slot);
  }
  setTimeout(() => m.invalidateSize(), 150);
  const u = `${USER.lat},${USER.lon}`;
  if (S.locOn && me && u !== lastUser) {
    lastUser = u;
    me.setLatLng([USER.lat, USER.lon]);
    if (!m.hasLayer(me)) me.addTo(m);
    if (!centered) { centered = true; m.setView(mapHome(), 16); }   // une seule fois, quand la position arrive
  }
  sync();
  startVehicles();
}

/* ---------- trams et bus en circulation ---------- */
const vehColor = (line: string): string => COLORS[lineLabel(line)] ?? COLORS[line] ?? (/^[A-F]$/.test(lineLabel(line)) ? "#0B4A9E" : "#1296A8");
const vehIcon = (line: string, h: number): L.DivIcon => L.divIcon({
  html: `<div class="veh" style="--c:${vehColor(line)};--t:${COLORS[lineLabel(line)] ? lineText(lineLabel(line)) : "#fff"}"><i class="va" style="transform:rotate(${h}deg)"></i><span class="vb">${esc(lineLabel(line))}</span></div>`,
  className: "lm-icon vm", iconSize: [34, 34], iconAnchor: [17, 17]
});

/** Indexe les arrêts par case pour ne tester que les voisins d'une position en pixels. */
function stopGap(m: L.Map, min: number): (p: L.LatLngTuple) => number {
  const cells = new Map<string, L.Point[]>();
  const add = (ll: L.LatLngExpression): void => {
    const pt = m.latLngToContainerPoint(ll);
    const key = `${Math.floor(pt.x / min)},${Math.floor(pt.y / min)}`;
    const cell = cells.get(key);
    if (cell) cell.push(pt);
    else cells.set(key, [pt]);
  };
  if (vectorStops) {
    for (const hit of vectorStops.queryRenderedFeatures({ layers: STOP_LAYERS })) {
      if (hit.geometry.type === "Point") add([hit.geometry.coordinates[1], hit.geometry.coordinates[0]]);
    }
  } else {
    for (const [id, layer] of shown) {
      if (id.startsWith("s:")) add((layer as L.Marker | L.CircleMarker).getLatLng());
    }
  }
  return p => {
    const pt = m.latLngToContainerPoint(p);
    const x = Math.floor(pt.x / min), y = Math.floor(pt.y / min);
    let distance = min;
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        const cell = cells.get(`${x + dx},${y + dy}`);
        if (cell) for (const stop of cell) distance = Math.min(distance, stop.distanceTo(pt));
      }
    }
    return distance;
  };
}

/**
 * Véhicule qui recouvrirait l'icône d'une station : il reste sur sa voie et attend juste avant l'icône (en arrivant), ou
 * se place juste après (en repartant). On cherche, le long de son propre tracé (virages compris), le premier point où il
 * ne touche plus aucune station. Un véhicule qui ne touche pas de station n'est jamais déplacé.
 */
function besideStops(m: L.Map, v: Vehicle, p: L.LatLngTuple, h: number, gap: (p: L.LatLngTuple) => number, min: number, now: number): L.LatLngTuple {
  const initialGap = gap(p);
  if (initialGap >= min) return p;
  const metersPerPx = 40_075_016.7 * Math.cos((p[0] * Math.PI) / 180) / (256 * 2 ** m.getZoom());
  const at = (px: number): L.LatLngTuple | null => vehiclePosAlong(v, px * metersPerPx, now);
  // arrive-t-il vers la station la plus proche, ou en repart-il ? (sa distance diminue-t-elle un peu plus loin sur le tracé ?)
  const ahead = at(4);
  const arriving = ahead ? gap(ahead) < initialGap : true;
  for (const sign of arriving ? [-1, 1] : [1, -1]) {
    for (let px = 3; px <= min * 4; px += 3) {
      const q = at(sign * px);
      if (!q) break;                    // tracé inconnu (véhicule à quai)
      if (gap(q) >= min) return q;
    }
  }
  // à quai, sans tracé en cours : le long du quai (droit), juste avant la station
  const r = (h * Math.PI) / 180, dir = L.point(Math.sin(r), -Math.cos(r)), pt = m.latLngToContainerPoint(p);
  for (let px = 3; px <= min * 4; px += 3) {
    const q = m.containerPointToLatLng(pt.add(dir.multiplyBy(-px)));
    if (gap([q.lat, q.lng]) >= min) return [q.lat, q.lng];
  }
  return p;
}

function syncVehicles(): void {
  if (!map || !vehLayer || zooming || dragging || document.hidden || !host?.isConnected) return;
  const b = map.getBounds().pad(0.3), seen = new Set<string>();
  const clearance = shownMode === "icons" ? 33 : 20;
  // de loin, seuls les trains restent affichés (peu nombreux, ils traversent toute la carte)
  const show = map.getZoom() >= DOT_ZOOM, trainsOnly = !show && map.getZoom() >= 10;
  const gap = show || trainsOnly ? stopGap(map, clearance) : null;
  const now = serverNow();
  const activeFollow = S.follow && !S.follow.paused ? VEHICLES.get(S.follow.id) : undefined;
  for (const v of show || trainsOnly ? VEHICLES.values() : activeFollow ? [activeFollow] : []) {
    const tracking = v === activeFollow;
    if (!tracking) {
      const k = vehicleKind(v);
      if ((trainsOnly && k !== "ter") || !S.layers[k] || (S.filter !== "all" && S.filter !== k)) continue;
      if (seen.size >= 149 && activeFollow && !seen.has(activeFollow.id)) continue;
    }
    const raw = vehiclePos(v, now);
    if (!tracking && (!b.contains(raw) || (baseRetro && v.id !== S.follow?.id && !onIsland(raw[0], raw[1])))) continue;
    const h = Math.round(vehicleHeading(v, now));
    const p = !tracking && gap ? besideStops(map, v, raw, h, gap, clearance, now) : raw;
    seen.add(v.id);
    let m = vehMarkers.get(v.id);
    if (!m) {
      m = L.marker(p, { icon: vehIcon(v.line, h), zIndexOffset: 500, keyboard: false, title: `${lineLabel(v.line)} vers ${v.dest}${v.w ? " · au terminus" : ""}${v.x ? " · immobilisé" : ""}${v.u ? " · position approximative" : ""}${v.n ? ` · trajet ${v.n}` : ""}` })
        .on("click", () => { startFollow(v.id); })
        .addTo(vehLayer);
      m.getElement()?.setAttribute("data-vid", v.id);   // pour scripts/check-map.mjs
      m.getElement()?.classList.toggle("vwaiting", !!v.w);
      m.getElement()?.classList.toggle("vshared", !!v.g);
      m.getElement()?.classList.toggle("vstall", !!v.x);
      m.getElement()?.classList.toggle("vapprox", !!v.u || (!AUTONOMOUS && !v.rt && v.m !== "ter"));
      vehMarkers.set(v.id, m);
    } else {
      m.setLatLng(p);
      m.getElement()?.classList.toggle("vwaiting", !!v.w);   // en attente au terminus, puis en route
      m.getElement()?.classList.toggle("vshared", !!v.g);    // position partagée par un voyageur à bord
      m.getElement()?.classList.toggle("vstall", !!v.x);     // immobilisé (panne, accident, bouchon)
      m.getElement()?.classList.toggle("vapprox", !!v.u || (!AUTONOMOUS && !v.rt && v.m !== "ter"));    // horaires figés par la CTS : position approximative
      // la flèche suit les virages du tracé, sans recréer l'icône
      const arrow = m.getElement()?.querySelector<HTMLElement>(".va");
      if (arrow) arrow.style.transform = `rotate(${h}deg)`;
    }
    if (seen.size >= 150 && (!activeFollow || seen.has(activeFollow.id))) break;
  }
  for (const [id, m] of vehMarkers) if (!seen.has(id)) { vehLayer.removeLayer(m); vehMarkers.delete(id); }
  followTick(now);
}

/* ---------- suivi d'un véhicule : la carte l'accompagne sur son trajet, le panneau affiche ses informations ---------- */
export function startFollow(id: string): void {
  const vehicle = VEHICLES.get(id);
  if (!vehicle) return;
  S.follow = { id, paused: false };
  S.overlay = null;
  if (S.sheet === 0) S.sheet = 1;
  render();
  focusFollow(vehicle);
}

function updateFollowAnchor(m: L.Map): L.Point {
  const sheet = document.querySelector<HTMLElement>(".sheet")?.offsetHeight ?? 0;
  const half = m.getSize().divideBy(2);
  followAnchor = L.point(Math.round(half.x), Math.round(half.y - sheet / 2));
  return half.subtract(followAnchor);
}

function rememberFollowPoint(m: L.Map): void {
  if (followAnchor && currentFollow() && !zooming && !dragging) {
    followViewPoint = m.containerPointToLatLng(followAnchor);
  }
}

/** Le repère suivi est dessiné dans la fenêtre, au-dessus des couches qui se déplacent. */
function syncFollowPin(): void {
  if (!followPin) return;
  const follow = currentFollow();
  const marker = follow ? vehMarkers.get(follow.id)?.getElement() : undefined;
  followPin.hidden = !marker || !followAnchor;
  if (marker && followAnchor && follow) {
    const content = marker.firstElementChild;
    if (content && followPin.dataset.vehicle !== follow.id) {
      followPin.replaceChildren(content.cloneNode(true));
      followPin.dataset.vehicle = follow.id;
    }
    for (const status of ["vwaiting", "vshared", "vstall", "vapprox"]) {
      followPin.classList.toggle(status, marker.classList.contains(status));
    }
    const bearing = marker.querySelector<HTMLElement>(".va");
    const arrow = followPin.querySelector<HTMLElement>(".va");
    if (bearing && arrow) arrow.style.transform = bearing.style.transform;
    followPin.style.left = `${followAnchor.x}px`;
    followPin.style.top = `${followAnchor.y}px`;
  }
  for (const [id, layer] of vehMarkers) {
    layer.getElement()?.classList.toggle("vtracked", !followPin.hidden && id === follow?.id);
  }
}

function limitMovement(point: L.Point, max: number): L.Point {
  const length = Math.hypot(point.x, point.y);
  return length > max ? point.multiplyBy(max / length) : point;
}

/** Une vitesse continue freine à l'arrêt et absorbe les décalages entre deux relevés. */
function animateFollow(at: number): void {
  followFrame = 0;
  const m = map, follow = S.follow;
  const vehicle = follow && VEHICLES.get(follow.id);
  if (!m || !followAnchor || !follow || follow.paused || follow === followJump || !vehicle
    || zooming || dragging || document.hidden || !host?.isConnected) {
    followMotion = undefined;
    return;
  }

  const zoom = m.getZoom();
  const center = m.project(m.getCenter());
  if (!followMotion || followMotion.follow !== follow || followMotion.zoom !== zoom) {
    followMotion = { follow, zoom, at, center, velocity: L.point(0, 0) };
  }
  const motion = followMotion;
  const elapsed = Math.min(0.05, (at - motion.at) / 1000);
  motion.at = at;

  const position = vehiclePos(vehicle);
  const target = m.project(position).add(m.getSize().divideBy(2).subtract(followAnchor));
  const metersPerPixel = 40_075_016.7 * Math.cos(position[0] * Math.PI / 180) / (256 * 2 ** zoom);
  const speedLimit = (vehicle.m === "ter" ? 160 : vehicle.m === "tram" ? 70 : 60) / (3.6 * metersPerPixel);
  const acceleration = (vehicle.m === "ter" ? 4 : 3) / metersPerPixel;
  const remaining = target.subtract(motion.center);
  const brakingSpeed = Math.sqrt(acceleration * Math.hypot(remaining.x, remaining.y));
  const desired = limitMovement(remaining, Math.min(speedLimit, brakingSpeed));
  const correction = desired.subtract(motion.velocity).multiplyBy(Math.min(1, 4 * elapsed));
  motion.velocity = motion.velocity.add(limitMovement(correction, acceleration * elapsed));
  motion.center = motion.center.add(motion.velocity.multiplyBy(elapsed));

  const offset = motion.center.subtract(center).round();
  if (offset.x || offset.y) m.panBy(offset, { animate: false, noMoveStart: true });
  followFrame = requestAnimationFrame(animateFollow);
}

function focusFollow(vehicle: Vehicle): void {
  const m = map, follow = S.follow;
  if (!m || !follow) return;
  const move = () => {
    if (followJump === follow) followJump = null;
    const current = VEHICLES.get(follow.id);
    if (!current || S.follow !== follow || follow.paused || S.tab !== "nearby") return;
    const zoom = Math.max(m.getZoom(), 16);
    const center = m.unproject(m.project(vehiclePos(current), zoom).add(updateFollowAnchor(m)), zoom);
    followMotion = undefined;
    followViewPoint = undefined;
    configureZoom(m);
    m.setView(center, zoom, { animate: false });
    syncVehicles();
  };
  if (baseRetro && island && !m.getBounds().contains(vehiclePos(vehicle))) {
    followJump = follow;
    syncFollowPin();
    void island.cover(move).finally(() => { if (followJump === follow) followJump = null; });
  } else move();
}

export function showIsland(): void {
  if (!map) return;
  S.follow = null;
  S.sheet = 0;
  render();
  map.fitBounds(islandBounds, { ...islandPadding, maxZoom: 13, animate: false });
  island?.refresh(map);
}

/**
 * « Parkings », « Vélo » : la carte avec seulement ces catégories. near : autour de vous, d'assez près pour voir les stations
 * (les Vélhop ne s'affichent pas de loin) ; sinon cadrée sur tous les points (les 12 P+R restent visibles de loin).
 */
export function showOnMap(kinds: Layer[], near = false): void {
  for (const k of Object.keys(S.layers) as Layer[]) S.layers[k] = kinds.includes(k);
  Object.assign(S, { tab: "nearby", overlay: null, follow: null, sheet: 0 });
  render();
  const pts = POIS.filter(p => kinds.includes(p.kind)).map(p => [p.lat, p.lon] as L.LatLngTuple);
  if (!pts.length) toast("Données momentanément indisponibles");
  if (!map) return;
  map.invalidateSize();                                       // taille réelle de la carte avant de la cadrer
  if (near) map.setView(mapHome(), ICON_ZOOM - 1, { animate: false });
  else if (pts.length) map.fitBounds(L.latLngBounds(pts), { padding: [40, 40], maxZoom: 15, animate: false });
  // la rangée des catégories montre celles qui sont affichées
  document.querySelector<HTMLElement>(`.lyr[data-layer="${kinds[0]}"]`)?.scrollIntoView({ inline: "center", block: "nearest" });
}

/** Véhicule trouvé par la recherche (code du trajet) : la carte s'ouvre centrée sur lui, et le suit */
export function followFromSearch(id: string): void {
  const v = VEHICLES.get(id);
  if (!v) { toast("Ce véhicule n’est plus en circulation"); return; }
  const k = vehicleKind(v);
  S.layers[k] = true;                                         // son repère doit pouvoir s'afficher
  if (S.filter !== "all" && S.filter !== k) S.filter = "all";
  Object.assign(S, { tab: "nearby", overlay: null, follow: { id, paused: false } });
  if (S.sheet === 0) S.sheet = 1;
  render();                                                   // affiche la carte
  focusFollow(v);
}

/** Chaque seconde : synchronise le suivi et le panneau, sans redessiner la page. */
function followTick(now: number): void {
  const f = S.follow;
  for (const [id, m] of vehMarkers) {
    const element = m.getElement();
    element?.classList.toggle("vfollow", id === f?.id);
  }
  if (map) configureZoom(map);
  if (map && currentFollow()) {
    updateFollowAnchor(map);
    rememberFollowPoint(map);
  }
  syncFollowPin();
  if (!f || !map) return;
  const v = VEHICLES.get(f.id), m = vehMarkers.get(f.id);
  if (!v) {
    // course terminée (ou véhicule sorti de la carte)
    S.follow = null; render(); toast("Le véhicule a terminé son trajet");
    return;
  }
  if (m && !f.paused && f !== followJump) {
    if (!followFrame) followFrame = requestAnimationFrame(animateFollow);
  }
  const info = followInfo(v, now), first = info.next[0];
  const set = (id: string, t: string): void => { const el = document.getElementById(id); if (el && el.textContent !== t) el.textContent = t; };
  set("fv-state", info.state);
  set("fv-next", first ? (first[1] < 1 ? "< 1 min" : first[1] + " min") : "—");
  set("fv-nextname", first ? first[0] : "terminus");
  const stops = document.getElementById("fv-stops"), html = followStops(info.next);
  if (stops && stops.dataset["h"] !== html) { stops.innerHTML = html; stops.dataset["h"] = html; }
}

/** Animation : une fois par seconde tant que la carte est affichée ; nouvelles positions toutes les 20 s */
function startVehicles(): void {
  if (vehTimer) return;
  const tick = (): void => {
    if (!host?.isConnected) { window.clearInterval(vehTimer); vehTimer = 0; return; }
    if (document.hidden || dragging || zooming) return;
    refreshVehicles(() => { syncVehicles(); if (S.overlay?.k === "veh") render(); });
    syncVehicles();
  };
  vehTimer = window.setInterval(tick, 1000);
  tick();
}

/** Boutons + et − du panneau d'outils (au même style que Réglages et Position) */
export const zoomBy = (d: 1 | -1): void => { if (map) (d > 0 ? map.zoomIn() : map.zoomOut()); };

export function recenter(): void {
  map?.setView(mapHome(), Math.max(map.getZoom(), 16));
}

// François SIROUX
