/** Réglages lus dans les variables du Worker (voir wrangler.jsonc). */
import type { Env } from "./env";

export interface Settings {
  /** mode CTS : « live » (défaut) ou « scheduled » (tout le temps réel est désactivé) */
  live: boolean;
  /** infos trafic (SIRI general-message) en plus des passages */
  traffic: boolean;
  token: string;
  base: string;
  root: string;
  requestor: string;
  etPollS: number;
  staleRealtimeS: number;
  rateLimitPerMin: number;
  ctsBudgetPerMin: number;
  origins: string[];
  geoUserAgent: string;
  /** services externes relayés par /geo/* (voir src/geo.ts) */
  geoAddressBase: string;
  geoWalkBase: string;
  geoBikeBase: string;
  transitBase: string;
  weatherUrl: string;
  velhopInfo: string;
  velhopStatus: string;
  occupationUrl: string;
  minAppVersion: string;
  version: string;
  /** JSON du compte de service Google Play Integrity ; vide = protocole inactif (les endpoints répondent 503) */
  integrityServiceAccount: string;
  integrityPackage: string;
  /** Empreintes SHA-256 (hex, minuscules) des certificats de signature acceptés ; vide = accepte celui du jeton */
  integrityCerts: string[];
  /** 1 : accepte aussi MEETS_BASIC_INTEGRITY (appareil non certifié) — pour un essai seulement */
  integrityAcceptBasic: boolean;
  /** 1 : les routes relayées exigent une session d'intégrité (Authorization: Bearer …) */
  integrityRequired: boolean;
  integritySessionS: number;
  /** JSON du compte de service Firebase (FCM) ; vide = alertes push désactivées */
  fcmServiceAccount: string;
}

const num = (v: string | undefined, d: number): number => {
  const n = Number(v);
  return v !== undefined && v !== "" && Number.isFinite(n) ? n : d;
};
const str = (v: string | undefined, d: string): string => (v && v.trim() ? v.trim() : d);

export function settings(env: Env): Settings {
  const token = (env.CTS_TOKEN ?? "").trim();
  const live = (env.CTS_MODE ?? "live") === "live" && token.length > 0;
  const etPollS = (n => (n <= 0 ? 0 : Math.max(20, n)))(num(env.ET_POLL_S, 30));
  return {
    live,
    traffic: live && env.CTS_TRAFFIC === "1",
    token,
    base: str(env.CTS_BASE, "https://api.cts-strasbourg.eu/v1/siri/2.0").replace(/\/+$/, ""),
    root: str(env.CTS_ROOT, "https://api.cts-strasbourg.eu/v1").replace(/\/+$/, ""),
    requestor: str(env.CTS_REQUESTOR, "kumm"),
    etPollS,
    staleRealtimeS: Math.max(0, num(env.STALE_REALTIME_S, 120)),
    rateLimitPerMin: Math.max(0, num(env.RATE_LIMIT_PER_MIN, 600)),
    ctsBudgetPerMin: Math.max(0, num(env.CTS_BUDGET_PER_MIN, 1500)),
    origins: (env.CORS_ORIGINS ?? "https://localhost,http://localhost,capacitor://localhost,http://localhost:5173")
      .split(",").map(o => o.trim()).filter(Boolean),
    geoUserAgent: str(env.GEO_USER_AGENT, "Kumm/1.0 (contact@kumm.fr)"),
    geoAddressBase: str(env.GEO_ADDRESS_BASE, "https://data.geopf.fr/geocodage/search"),
    geoWalkBase: str(env.GEO_WALK_BASE, "https://routing.openstreetmap.de/routed-foot/route/v1/foot"),
    geoBikeBase: str(env.GEO_BIKE_BASE, "https://routing.openstreetmap.de/routed-bike/route/v1/bike"),
    transitBase: str(env.TRANSIT_BASE, "https://api.transitous.org/api/v5/plan"),
    weatherUrl: str(env.WEATHER_URL, "https://api.open-meteo.com/v1/forecast?latitude=48.58&longitude=7.75&current=temperature_2m,precipitation,weather_code&minutely_15=precipitation,precipitation_probability&forecast_minutely_15=8&timezone=Europe%2FParis"),
    velhopInfo: str(env.VELHOP_INFO, "https://gbfs.nextbike.net/maps/gbfs/v2/nextbike_ae/fr/station_information.json"),
    velhopStatus: str(env.VELHOP_STATUS, "https://gbfs.nextbike.net/maps/gbfs/v2/nextbike_ae/fr/station_status.json"),
    occupationUrl: str(env.OCCUPATION_URL, "https://data.strasbourg.eu/api/explore/v2.1/catalog/datasets/occupation-parkings-temps-reel/records?limit=100"),
    minAppVersion: str(env.MIN_APP_VERSION, "0.0.0"),
    version: str(env.APP_VERSION, "0.1.0"),
    integrityServiceAccount: (env.PLAY_INTEGRITY_SERVICE_ACCOUNT ?? "").trim(),
    integrityPackage: str(env.PLAY_INTEGRITY_PACKAGE, "fr.kumm.app"),
    integrityCerts: (env.PLAY_INTEGRITY_CERT_SHA256 ?? "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean),
    integrityAcceptBasic: env.PLAY_INTEGRITY_ACCEPT_BASIC === "1",
    integrityRequired: env.INTEGRITY_REQUIRED === "1",
    integritySessionS: Math.max(60, num(env.INTEGRITY_SESSION_S, 3600)),
    fcmServiceAccount: (env.FCM_SERVICE_ACCOUNT ?? "").trim(),
  };
}
