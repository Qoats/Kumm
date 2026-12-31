/**
 * Relais Kumm sur Cloudflare Workers : garde le jeton CTS côté serveur et sert les clients autonomes
 * (web statique / Android) : passages en direct, infos trafic, P+R, Vélhop, prévisions, véhicules estimés,
 * ponctualité, widgets. La collecte et l'état vivent dans le Durable Object « RelayState » (un seul par compte).
 */
import type { Env } from "./env";
import { settings, type Settings } from "./config";
import { CtsClient, describeError, fetchHttp } from "./cts";
import { geoUpstream } from "./geo";

export { RelayState } from "./relay";

/** Services CTS relayés directement (hors collecte) : durée de cache en secondes */
const PROXY: Record<string, number> = {
  "stoppoints-discovery": 3600,
  "lines-discovery": 3600,
  "veloparc": 3600,
  "retail-outlet": 3600,
};
/** Services collectés par le Durable Object : jamais relayés à la demande (sauf stop-monitoring depuis la photo) */
const COLLECTED = new Set(["stop-monitoring", "estimated-timetable", "general-message", "park-and-ride"]);
const REF = /^[A-Za-z0-9_.\-]{1,60}$/;

// Date.now() vaut 0 au chargement du module dans workerd : le début d'activité est retenu au premier appel
const workerStats = { started: 0, requests: 0, limited: 0, errors5xx: 0 };

/** Limite de requêtes par adresse et par minute (en mémoire de l'isolat : approximation suffisante pour un relais public) */
const hits = new Map<string, { n: number; reset: number }>();
function withinLimit(key: string, limit: number, now = Date.now()): boolean {
  if (limit <= 0) return true;
  let h = hits.get(key);
  if (!h || h.reset < now) { h = { n: 0, reset: now + 60_000 }; hits.set(key, h); if (hits.size > 5000) for (const [k, v] of hits) if (v.reset < now) hits.delete(k); }
  return ++h.n <= limit;
}

const SECURITY: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
};

function text(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8", ...headers } });
}
function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...headers } });
}

/** Transmet une requête interne au Durable Object et renvoie sa réponse telle quelle (statut, type, corps). */
async function askRelay(env: Env, path: string, headers: Record<string, string> = {}, init: { method?: string; body?: string; headers?: Record<string, string> } = {}): Promise<Response> {
  const stub = env.RELAY.get(env.RELAY.idFromName("kumm"));
  let r: Response;
  try {
    r = await stub.fetch("https://relay.internal" + path, { method: init.method ?? "GET", body: init.body, headers: init.headers });
  } catch (e) {
    return text(502, "Relais indisponible : " + describeError(e));
  }
  const out = new Headers();
  const ct = r.headers.get("Content-Type");
  if (ct) out.set("Content-Type", ct);
  for (const [k, v] of Object.entries(headers)) out.set(k, v);
  return new Response(r.body, { status: r.status, headers: out });
}

/** Corps de requête borné (16 Ko suffisent pour un jeton Play Integrity) ; null si trop long. */
async function readBody(req: Request, max: number): Promise<string | null> {
  const announced = Number(req.headers.get("Content-Length") ?? "0");
  if (Number.isFinite(announced) && announced > max) return null;
  const body = await req.text();
  return body.length > max ? null : body;
}

/** Session d'intégrité valide ? (demande au Durable Object, qui garde défis et sessions en SQLite) */
async function integrityAllowed(env: Env, authorization: string | null): Promise<boolean> {
  if (!authorization) return false;
  try {
    const stub = env.RELAY.get(env.RELAY.idFromName("kumm"));
    const r = await stub.fetch("https://relay.internal/integrity/check", { method: "GET", headers: { Authorization: authorization } });
    return r.status === 200;
  } catch {
    return false;
  }
}

/** Relaie un service externe /geo/* (adresses, itinéraires, météo) avec le cache de l'edge (port de server/geo.ts). */
async function proxyGeo(s: Settings, g: { url: string; ttl: number }, waitUntil: (p: Promise<unknown>) => void): Promise<Response> {
  const cache = caches.default;
  const key = new Request("https://kumm-relay.internal/upstream/geo?url=" + encodeURIComponent(g.url), { method: "GET" });
  try {
    const hit = await cache.match(key);
    if (hit) return new Response(hit.body, { status: hit.status, headers: hit.headers });
  } catch { /* cache indisponible : appel direct */ }
  try {
    const r = await fetchHttp(g.url, { "User-Agent": s.geoUserAgent, Accept: "application/json" });
    if (r.status !== 200) return new Response(r.body, { status: r.status, headers: { "Content-Type": r.type } });
    const out = new Response(r.body, { status: 200, headers: { "Content-Type": r.type, "Cache-Control": `public, max-age=${g.ttl}` } });
    waitUntil(cache.put(key, out.clone()).catch(() => undefined));
    return out;
  } catch (e) {
    return text(502, "Service injoignable : " + describeError(e));
  }
}

/** Relaie un service CTS public (liste des arrêts, lignes, points de vente) avec le cache de l'edge. */
async function proxyCts(s: Settings, name: string, ttl: number, waitUntil: (p: Promise<unknown>) => void): Promise<Response> {
  const cache = caches.default;
  const key = new Request("https://kumm-relay.internal/upstream/" + name + "?requestor=" + encodeURIComponent(s.requestor), { method: "GET" });
  try {
    const hit = await cache.match(key);
    if (hit) return new Response(hit.body, { status: hit.status, headers: hit.headers });
  } catch { /* cache indisponible : appel direct */ }
  try {
    const cts = new CtsClient(s);
    const siriOnly = name === "stoppoints-discovery" || name === "lines-discovery";
    const r = await cts.fetchUpstream(name, "?RequestorRef=" + encodeURIComponent(s.requestor), siriOnly);
    if (r.status !== 200) return new Response(r.body, { status: r.status, headers: { "Content-Type": r.type } });
    const out = new Response(r.body, { status: 200, headers: { "Content-Type": r.type, "Cache-Control": `public, max-age=${ttl}` } });
    waitUntil(cache.put(key, out.clone()).catch(() => undefined));
    return out;
  } catch (e) {
    return text(502, "Service injoignable : " + describeError(e));
  }
}

async function health(env: Env, s: Settings): Promise<Response> {
  const started = Date.now();
  const worker = {
    ok: true, version: s.version,
    worker: {
      uptime_s: Math.round((started - workerStats.started) / 1000),
      requetes: { total: workerStats.requests, refusees_429: workerStats.limited, erreurs_5xx: workerStats.errors5xx },
    },
  };
  const stub = env.RELAY.get(env.RELAY.idFromName("kumm"));
  try {
    const r = await stub.fetch("https://relay.internal/status", { method: "GET" });
    const body = await r.json<Record<string, unknown>>();
    return json(200, { ...worker, ...body, worker: worker.worker }, { "Cache-Control": "no-store" });
  } catch (e) {
    return json(200, { ...worker, ok: false, relay: { erreur: describeError(e) } }, { "Cache-Control": "no-store" });
  }
}

async function handle(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const s = settings(env);
  const url = new URL(req.url);
  const p = url.pathname;
  const origin = req.headers.get("Origin");
  const cors: Record<string, string> = {};
  if (origin && s.origins.includes(origin)) { cors["Access-Control-Allow-Origin"] = origin; cors["Vary"] = "Origin"; }

  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        ...cors,
        "Access-Control-Allow-Methods": "GET, HEAD, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, X-Kumm-Device, Authorization",
        "Access-Control-Max-Age": "86400",
      },
    });
  }
  // seules écritures possibles : Play Integrity (défi, session), signalements (POST /api/report), alertes push
  const isIntegrityPath = p.startsWith("/api/integrity/");
  const isWrite = req.method === "POST" && (isIntegrityPath || p === "/api/report" || p === "/api/alerts" || p === "/api/arrival");
  if (req.method !== "GET" && req.method !== "HEAD" && !isWrite) return text(405, "Méthode non autorisée", cors);

  if (p === "/api/kumm-mode") {
    return json(200, { protocol: 1, cts: s.live ? "live" : "scheduled", traffic: s.traffic, private: false }, { ...cors, "Cache-Control": "no-store" });
  }
  if (p === "/health") return health(env, s);

  const isService = p.startsWith("/api/") || p.startsWith("/geo/") || p.startsWith("/poi/");
  if (isService && !withinLimit("api|" + (req.headers.get("CF-Connecting-IP") ?? "?"), s.rateLimitPerMin)) {
    return text(429, "Trop de requêtes : réessayez dans une minute", { ...cors, "Retry-After": "60" });
  }

  // Play Integrity : défi à usage unique, puis échange du jeton contre une session (traités par le Durable Object)
  if (isIntegrityPath) {
    const known = p === "/api/integrity/challenge" || p === "/api/integrity/session";
    if (p === "/api/integrity/challenge" && req.method === "POST") {
      return askRelay(env, "/integrity/challenge", { ...cors, "Cache-Control": "no-store" }, { method: "POST" });
    }
    if (p === "/api/integrity/session" && req.method === "POST") {
      const body = await readBody(req, 16_000);
      if (body === null) return text(413, "Requête trop longue", { ...cors, "Cache-Control": "no-store" });
      return askRelay(env, "/integrity/session", { ...cors, "Cache-Control": "no-store" }, { method: "POST", body });
    }
    return known ? text(405, "Méthode non autorisée", cors) : text(404, "Endpoint inconnu", cors);
  }
  // INTEGRITY_REQUIRED=1 : toutes les routes relayées exigent une session (relais Android dédié)
  if (s.integrityRequired && isService) {
    if (!(await integrityAllowed(env, req.headers.get("Authorization")))) {
      return text(401, "Session d'intégrité requise", { ...cors, "Cache-Control": "no-store" });
    }
  }

  // Alertes push (FCM) : abonnement aux perturbations d'une ligne, alerte avant un passage
  if ((p === "/api/alerts" || p === "/api/arrival") && req.method === "POST") {
    const body = await readBody(req, 4096);
    if (body === null) return text(413, "Requête trop longue", { ...cors, "Cache-Control": "no-store" });
    return askRelay(env, p === "/api/alerts" ? "/alerts" : "/arrival", { ...cors, "Cache-Control": "no-store" }, { method: "POST", body });
  }

  // Signalements des voyageurs : POST /api/report { stop, kind, device, vote? }, GET /api/reports?stop=… (X-Kumm-Device)
  if (p === "/api/report" && req.method === "POST") {
    const body = await readBody(req, 4096);
    if (body === null) return text(413, "Requête trop longue", { ...cors, "Cache-Control": "no-store" });
    return askRelay(env, "/report", { ...cors, "Cache-Control": "no-store" },
      { method: "POST", body, headers: { "X-Kumm-Ip": req.headers.get("CF-Connecting-IP") ?? "" } });
  }
  if (p === "/api/reports") {
    const stop = (url.searchParams.get("stop") ?? "").slice(0, 40);
    const device = (req.headers.get("X-Kumm-Device") ?? "").slice(0, 64);
    return askRelay(env, "/reports?stop=" + encodeURIComponent(stop), { ...cors, "Cache-Control": "private, no-store" }, { headers: { "X-Kumm-Device": device } });
  }

  // Détail d'une course pour un trajet suivi : GET /api/trip?id=… ou ?stop=…&line=…&dest=…
  if (p === "/api/trip") {
    return askRelay(env, "/trip" + url.search, { ...cors, "Cache-Control": "no-store" });
  }

  // Relais des services externes : adresses (BAN), marche/vélo (OSRM), transports (Transitous), météo (Open-Meteo)
  if (p.startsWith("/geo/")) {
    const g = geoUpstream(url, s);
    if (!g) return text(400, "Paramètres invalides", cors);
    return proxyGeo(s, g, pr => ctx.waitUntil(pr));
  }

  if (p === "/api/cts/departures") {
    const refs = [...new Set(url.searchParams.getAll("MonitoringRef"))].sort();
    if (!refs.length || refs.length > 30 || refs.some(ref => !REF.test(ref))) return text(400, "Codes de quai invalides", cors);
    if (!s.live) return text(503, "Temps réel CTS indisponible", cors);
    return askRelay(env, "/departures?refs=" + refs.map(encodeURIComponent).join(","), { ...cors, "Cache-Control": "no-store" });
  }

  if (p === "/api/messages") return askRelay(env, "/messages", { ...cors, "Cache-Control": "no-store" });

  if (p === "/api/stats") {
    const line = url.searchParams.get("line");
    if (line !== null && !/^[A-Za-z0-9]{1,6}$/.test(line)) return text(400, "Ligne invalide", cors);
    return askRelay(env, "/stats" + (line ? "?line=" + encodeURIComponent(line) : ""), cors);
  }

  if (p === "/api/cts/vehicles") {
    if (!s.live) return text(503, "Positions CTS indisponibles", cors);
    return askRelay(env, "/vehicles", { ...cors, "Cache-Control": "no-store" });
  }

  if (p === "/api/quay-lines" || p === "/api/quay-modes") {
    return askRelay(env, p.slice("/api".length), { ...cors, "Cache-Control": "public, max-age=600" });
  }

  if (p.startsWith("/api/widget/")) {
    const w = p.slice("/api/widget/".length);
    return askRelay(env, "/widget/" + w + url.search, cors);
  }

  if (p === "/poi/velhop") return askRelay(env, "/velhop", { ...cors, "Cache-Control": "no-store" });
  if (p === "/poi/pr") return askRelay(env, "/pr", { ...cors, "Cache-Control": "no-store" });
  if (p === "/poi/velhop-forecast") {
    const id = (url.searchParams.get("id") ?? "").slice(0, 60);
    if (!/^(velhop-)?[\w-]+$/.test(id)) return text(400, "Station inconnue", cors);
    return askRelay(env, "/forecast?kind=velhop&id=" + encodeURIComponent(id), cors);
  }
  if (p === "/poi/pr-forecast") {
    const id = (url.searchParams.get("id") ?? "").slice(0, 40);
    if (!id) return text(400, "Paramètres invalides", cors);
    return askRelay(env, "/forecast?kind=pr&id=" + encodeURIComponent(id), cors);
  }

  // Services CTS relayés directement (liste des arrêts, lignes, points de vente)
  if (p.startsWith("/api/")) {
    const name = p.slice("/api/".length);
    if (COLLECTED.has(name)) {
      if (name === "stop-monitoring") {
        const refs = url.searchParams.getAll("MonitoringRef");
        if (refs.length !== 1 || !REF.test(refs[0])) return text(400, "Paramètres invalides", cors);
        if (!s.live) return text(503, "Temps réel CTS indisponible", cors);
        return askRelay(env, "/stop-monitoring?ref=" + encodeURIComponent(refs[0]), cors);
      }
      if (!s.live) return text(503, "Temps réel CTS indisponible", cors);
      if (name === "general-message" && !s.traffic) return text(503, "Prochainement disponible", cors);
      return text(503, "Utilisez les données collectées par Kumm", cors);
    }
    if (Object.hasOwn(PROXY, name)) {
      if (!s.live) return text(503, "Temps réel CTS indisponible", cors);
      return proxyCts(s, name, PROXY[name], pr => ctx.waitUntil(pr));
    }
    return text(404, "Endpoint inconnu", cors);
  }

  if (p === "/ter-stations") return json(200, { items: [] }, { "Cache-Control": "public, max-age=3600" });
  if (p === "/trains") return text(404, "Gare inconnue");

  return text(404, "Endpoint inconnu", cors);
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (!workerStats.started) workerStats.started = Date.now();
    workerStats.requests++;
    const corsOrigin = req.headers.get("Origin");
    let res: Response;
    const started = Date.now();
    try {
      res = await handle(req, env, ctx);
    } catch (e) {
      console.error("Erreur inattendue :", describeError(e));
      res = text(500, "Erreur du serveur");
    }
    const ms = Date.now() - started;
    if (res.status === 429) workerStats.limited++;
    if (res.status >= 500) workerStats.errors5xx++;
    if (res.status >= 500 || ms > 3000) console.warn(`${req.method} ${new URL(req.url).pathname.slice(0, 80)} ${res.status} ${ms} ms`);

    const headers = new Headers(res.headers);
    for (const [k, v] of Object.entries(SECURITY)) if (!headers.has(k)) headers.set(k, v);
    if (corsOrigin && !headers.has("Access-Control-Allow-Origin")) {
      // les réponses du Durable Object ne portent pas le CORS : on l'ajoute ici si l'origine est autorisée
      try { if (settings(env).origins.includes(corsOrigin)) { headers.set("Access-Control-Allow-Origin", corsOrigin); headers.set("Vary", "Origin"); } } catch { /* rien */ }
    }
    if (req.method === "HEAD") return new Response(null, { status: res.status, headers });
    return new Response(res.body, { status: res.status, headers });
  },
};
