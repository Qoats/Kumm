/**
 * Play Integrity côté relais Cloudflare : prouve qu'une requête vient de l'application officielle installée sur un
 * appareil sain, pour protéger le relais CTS d'un usage abusif. Désactivé tant que PLAY_INTEGRITY_SERVICE_ACCOUNT
 * (JSON du compte de service Google, secret du Worker) n'est pas défini.
 * - POST /api/integrity/challenge : défi aléatoire à usage unique, valable 5 minutes ;
 * - POST /api/integrity/session { challenge, integrityToken } : le jeton est vérifié auprès de Google Play Integrity
 *   avec un jeton d'accès OAuth2 du compte de service (scope playintegrity ; Google refuse les clés d'API sur cette
 *   méthode), l'empreinte SHA-256 du défi doit correspondre (contrat de web/src/integrity.ts), le paquet et le
 *   certificat de signature sont contrôlés, puis une session est remise ;
 * - INTEGRITY_REQUIRED=1 : les routes relayées exigent « Authorization: Bearer <session> ».
 * Défis et sessions vivent dans SQLite (Durable Object) : un redémarrage de l'isolat ne les perd pas.
 */
import type { Settings } from "./config";
import type { Sql } from "./sql";
import { b64url, googleAccessToken, parseServiceAccount, type FetchLike } from "./google";

export { b64url, parseServiceAccount };
export type { FetchLike };

/** Tables SQLite du protocole (créées par le Durable Object au démarrage). */
export const INTEGRITY_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS integrity_challenge (challenge TEXT PRIMARY KEY, hash TEXT NOT NULL, exp INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS integrity_session (id TEXT PRIMARY KEY, exp INTEGER NOT NULL)",
];

const CHALLENGE_TTL_MS = 5 * 60_000;
const enc = new TextEncoder();

function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  crypto.getRandomValues(out);
  return out;
}

export function toHex(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += b.toString(16).padStart(2, "0");
  return s;
}

async function sha256Hex(text: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(text))));
}

/** Base64 standard ou URL, avec ou sans « = » (Google renvoie du base64 standard sans rembourrage). 32 octets attendus. */
export function decodeHash(s: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/_=-]{20,100}$/.test(s)) return null;
  const norm = s.replaceAll("-", "+").replaceAll("_", "/");
  const padded = norm + "=".repeat((4 - (norm.length % 4)) % 4);
  let raw: string;
  try { raw = atob(padded); } catch { return null; }
  if (raw.length !== 32) return null;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** Comparaison à durée constante (les deux empreintes font toujours 32 octets). */
function sameHash(hex: string, hash: Uint8Array): boolean {
  if (hex.length !== 64 || hash.length !== 32) return false;
  let diff = 0;
  for (let i = 0; i < 32; i++) diff |= parseInt(hex.slice(i * 2, i * 2 + 2), 16) ^ hash[i];
  return diff === 0;
}

/** Jeton « Authorization: Bearer … » (format d'une session Kumm), ou null. */
export function bearerToken(header: string | null): string | null {
  if (typeof header !== "string") return null;
  const m = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(header.trim());
  return m ? m[1] : null;
}

/** Défis et sessions, dans SQLite (une seule instance du Durable Object par compte). */
export class IntegrityStore {
  constructor(private readonly sql: Sql) {}

  private purge(now: number): void {
    this.sql.exec("DELETE FROM integrity_challenge WHERE exp < ?", now);
    this.sql.exec("DELETE FROM integrity_session WHERE exp < ?", now);
  }

  async createChallenge(now = Date.now()): Promise<string> {
    this.purge(now);
    const challenge = b64url(randomBytes(24));
    const hash = await sha256Hex(challenge);
    this.sql.exec("INSERT INTO integrity_challenge (challenge, hash, exp) VALUES (?, ?, ?)", challenge, hash, now + CHALLENGE_TTL_MS);
    return challenge;
  }

  /** Consomme le défi (même expiré : il ne resservira pas) et renvoie l'empreinte attendue, ou null s'il est inconnu ou expiré. */
  consumeChallenge(challenge: string, now = Date.now()): string | null {
    const rows = this.sql.exec<{ hash: string; exp: number }>("SELECT hash, exp FROM integrity_challenge WHERE challenge = ?", challenge).toArray();
    if (!rows.length) return null;
    this.sql.exec("DELETE FROM integrity_challenge WHERE challenge = ?", challenge);
    return rows[0].exp >= now ? rows[0].hash : null;
  }

  async issueSession(ttlS: number, now = Date.now()): Promise<{ token: string; expiresAt: number }> {
    this.purge(now);
    const token = b64url(randomBytes(32));
    const expiresAt = now + ttlS * 1000;
    // seul le SHA-256 du jeton est conservé : une lecture de la base ne donne pas de session utilisable
    this.sql.exec("INSERT INTO integrity_session (id, exp) VALUES (?, ?)", await sha256Hex(token), expiresAt);
    return { token, expiresAt };
  }

  async sessionValid(token: string, now = Date.now()): Promise<boolean> {
    if (!/^[A-Za-z0-9_-]{20,200}$/.test(token)) return false;
    const rows = this.sql.exec<{ exp: number }>("SELECT exp FROM integrity_session WHERE id = ?", await sha256Hex(token)).toArray();
    return rows.length > 0 && rows[0].exp > now;
  }

  status(now = Date.now()): { defis_en_attente: number; sessions: number } {
    const count = (q: string): number => this.sql.exec<{ n: number }>(q, now).toArray()[0]?.n ?? 0;
    return {
      defis_en_attente: count("SELECT COUNT(*) AS n FROM integrity_challenge WHERE exp >= ?"),
      sessions: count("SELECT COUNT(*) AS n FROM integrity_session WHERE exp > ?"),
    };
  }
}

/** Ce que Google répond après vérification d'un jeton (formes qui nous intéressent). */
export interface IntegrityVerdict {
  requestHash?: string;
  packageName?: string;
  /** Empreintes SHA-256 (hex) des certificats de signature du paquet. */
  certificates: string[];
  meetsDevice: boolean;
  meetsBasic: boolean;
  error?: string;
}

const GOOGLE_URL = "https://playintegrity.googleapis.com/v1/";
const INTEGRITY_SCOPE = "https://www.googleapis.com/auth/playintegrity";

export const integrityConfigured = (s: Settings): boolean => parseServiceAccount(s.integrityServiceAccount) !== null;

/** Vérifie un jeton auprès de Google Play Integrity (compte de service détenu par le Worker, jamais par l'application). */
export async function verifyIntegrityToken(s: Settings, token: string, fetchFn: FetchLike = fetch, now = Date.now()): Promise<IntegrityVerdict> {
  const sa = parseServiceAccount(s.integrityServiceAccount);
  if (!sa) return { certificates: [], meetsDevice: false, meetsBasic: false, error: "Compte de service Play Integrity invalide" };
  // un jeton d'accès par échange de session : une requête de plus par heure et par client
  const auth = await googleAccessToken(sa, INTEGRITY_SCOPE, fetchFn, now);
  if (!auth.token) return { certificates: [], meetsDevice: false, meetsBasic: false, error: auth.error };
  const url = GOOGLE_URL + encodeURIComponent(s.integrityPackage) + ":decodeIntegrityToken";
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), 6000);
  try {
    const r = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + auth.token },
      body: JSON.stringify({ integrityToken: token }),
      signal: ctl.signal,
    });
    const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    const payload = (j["tokenPayloadExternal"] ?? {}) as Record<string, unknown>;
    const request = (payload["requestDetails"] ?? {}) as Record<string, unknown>;
    const app = (payload["appIntegrity"] ?? {}) as Record<string, unknown>;
    const device = (payload["deviceIntegrity"] ?? {}) as Record<string, unknown>;
    const verdicts = Array.isArray(device["deviceRecognitionVerdict"]) ? device["deviceRecognitionVerdict"].map(String) : [];
    const err = (j["error"] ?? {}) as Record<string, unknown>;
    const message = typeof err["message"] === "string" ? err["message"] : "";
    return {
      requestHash: typeof request["requestHash"] === "string" ? request["requestHash"] : undefined,
      packageName: typeof app["packageName"] === "string" ? app["packageName"] : undefined,
      certificates: Array.isArray(app["certificateSha256Digest"]) ? app["certificateSha256Digest"].map(String) : [],
      meetsDevice: verdicts.includes("MEETS_DEVICE_INTEGRITY"),
      meetsBasic: verdicts.includes("MEETS_BASIC_INTEGRITY"),
      error: r.ok ? undefined : `HTTP ${r.status} ${message}`.trim(),
    };
  } catch {
    return { certificates: [], meetsDevice: false, meetsBasic: false, error: "Google Play Integrity injoignable" };
  } finally {
    clearTimeout(to);
  }
}

export interface ExchangeResult { status: number; msg?: string; token?: string; expiresAt?: number }

/** Échange d'un défi contre une session ; le défi est consommé même si la vérification échoue. */
export async function exchangeIntegrity(
  body: unknown,
  store: IntegrityStore,
  s: Settings,
  verify: (token: string) => Promise<IntegrityVerdict>,
  now = Date.now()
): Promise<ExchangeResult> {
  if (!integrityConfigured(s)) return { status: 503, msg: "Play Integrity non configuré sur ce serveur" };
  const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  const challenge = typeof b["challenge"] === "string" ? b["challenge"] : "";
  const token = typeof b["integrityToken"] === "string" ? b["integrityToken"] : "";
  if (!challenge || !token || token.length > 10_000) return { status: 400, msg: "Demande invalide" };
  const heldHex = store.consumeChallenge(challenge, now);
  if (!heldHex) return { status: 400, msg: "Défi inconnu ou expiré" };
  const verdict = await verify(token);
  if (verdict.error) return { status: 502, msg: "Vérification Google indisponible : " + verdict.error.slice(0, 120) };
  const hash = decodeHash(verdict.requestHash ?? "");
  if (!hash || !sameHash(heldHex, hash)) return { status: 400, msg: "Empreinte du défi invalide" };
  if (verdict.packageName !== s.integrityPackage) return { status: 403, msg: "Application non reconnue" };
  if (s.integrityCerts.length && !verdict.certificates.some(c => s.integrityCerts.includes(c.toLowerCase()))) {
    return { status: 403, msg: "Certificat de signature non reconnu" };
  }
  if (!(verdict.meetsDevice || (s.integrityAcceptBasic && verdict.meetsBasic))) return { status: 403, msg: "Intégrité de l'appareil non vérifiée" };
  const session = await store.issueSession(s.integritySessionS, now);
  return { status: 200, token: session.token, expiresAt: session.expiresAt };
}
