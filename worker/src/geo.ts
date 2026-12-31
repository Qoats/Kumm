/**
 * Relais vers les services externes d'adresses et d'itinéraires (port de server/geo.ts) :
 * géocodage (Géoplateforme / BAN), marche et vélo (OSRM), transports en commun (Transitous), météo (Open-Meteo).
 * Aucune URL fournie par le client n'est relayée : chaque adresse est reconstruite à partir de paramètres validés.
 */
import type { Settings } from "./config";

const LATLON = /^-?\d{1,3}(\.\d+)?,-?\d{1,3}(\.\d+)?$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

export interface GeoUpstream {
  url: string;
  /** durée de cache, en secondes */
  ttl: number;
}

function osrm(base: string, from: string, to: string, alternatives: boolean): string {
  const [fa, fo] = from.split(","), [ta, tn] = to.split(",");
  return `${base}/${fo},${fa};${tn},${ta}?overview=full&geometries=geojson&steps=true&alternatives=${alternatives}`;
}

/** Construit l'adresse du service externe à partir de paramètres validés (jamais d'URL fournie par le client). */
export function geoUpstream(url: URL, s: Settings): GeoUpstream | null {
  if (url.pathname === "/geo/address") {
    const q = (url.searchParams.get("q") ?? "").trim().slice(0, 100);
    if (q.length < 2) return null;
    const u = new URL(s.geoAddressBase);
    u.searchParams.set("q", q);
    u.searchParams.set("limit", "8");
    u.searchParams.set("autocomplete", "1");
    u.searchParams.set("lat", "48.5846"); // on favorise les résultats proches de Strasbourg
    u.searchParams.set("lon", "7.7507");
    return { url: u.toString(), ttl: 3600 };
  }
  if (url.pathname === "/geo/transit") {
    const from = url.searchParams.get("from") ?? "", to = url.searchParams.get("to") ?? "", time = url.searchParams.get("time");
    const arrive = url.searchParams.get("arrive") === "1"; // « Arriver avant » l'heure donnée (sinon « Partir à »)
    if (!LATLON.test(from) || !LATLON.test(to) || (time !== null && !ISO_TIME.test(time)) || (arrive && time === null)) return null;
    const u = new URL(s.transitBase);
    u.searchParams.set("fromPlace", from);
    u.searchParams.set("toPlace", to);
    u.searchParams.set("numItineraries", "5");
    u.searchParams.set("language", "fr");
    u.searchParams.set("detailedTransfers", "false");
    if (!s.live) u.searchParams.set("realtimeMode", "OFF");
    if (time) u.searchParams.set("time", time);
    if (arrive) u.searchParams.set("arriveBy", "true");
    // sans escaliers : correspondances et accès aux quais par ascenseurs et rampes (profil fauteuil roulant de MOTIS)
    if (url.searchParams.get("stepfree") === "1") u.searchParams.set("pedestrianProfile", "WHEELCHAIR");
    return { url: u.toString(), ttl: 60 };
  }
  // météo du centre de Strasbourg (aucune position de l'utilisateur n'est transmise)
  if (url.pathname === "/geo/weather") return { url: s.weatherUrl, ttl: 600 };
  if (url.pathname === "/geo/walk") {
    const from = url.searchParams.get("from") ?? "", to = url.searchParams.get("to") ?? "";
    if (!LATLON.test(from) || !LATLON.test(to)) return null;
    return { url: osrm(s.geoWalkBase, from, to, false), ttl: 300 };
  }
  if (url.pathname === "/geo/bike") {
    const from = url.searchParams.get("from") ?? "", to = url.searchParams.get("to") ?? "";
    if (!LATLON.test(from) || !LATLON.test(to)) return null;
    return { url: osrm(s.geoBikeBase, from, to, true), ttl: 300 };
  }
  return null;
}
