/**
 * Play Integrity (relais Android) : prouve qu'une requête vient de l'application officielle installée sur un appareil
 * sain, pour protéger le relais CTS d'un usage abusif. Désactivé tant que PLAY_INTEGRITY_KEY n'est pas défini.
 * - POST /api/integrity/challenge : défi aléatoire à usage unique, valable 5 minutes ;
 * - POST /api/integrity/session { challenge, integrityToken } : le jeton est vérifié auprès de Google Play Integrity,
 *   l'empreinte du défi doit correspondre (SHA-256, comme dans web/src/integrity.ts), puis une session est remise ;
 * - INTEGRITY_REQUIRED=1 : /api/cts/* exige « Authorization: Bearer <session> » (voir server/index.ts).
 * Aucun jeton ni secret n'est écrit sur disque : défis et sessions vivent en mémoire (un redémarrage déconnecte les
 * clients, qui obtiennent une nouvelle session au prochain défi).
 */
import crypto from "node:crypto";
import { INTEGRITY_ACCEPT_BASIC, INTEGRITY_CERTS, INTEGRITY_KEY, INTEGRITY_PACKAGE, INTEGRITY_REQUIRED, INTEGRITY_SESSION_S } from "./config.js";

const CHALLENGE_TTL_MS = 5 * 60_000;

/** Défi → empreinte SHA-256 du texte du défi et fin de validité. */
const challenges = new Map<string, { hash: Buffer; exp: number }>();
/** Session → expiration. */
const sessions = new Map<string, number>();

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of challenges) if (v.exp < now) challenges.delete(k);
  for (const [k, v] of sessions) if (v < now) sessions.delete(k);
}, 60_000).unref();

export const integrityConfigured = (): boolean => INTEGRITY_KEY !== "";

const b64url = (b: Buffer): string => b.toString("base64url");

export function createChallenge(): string | null {
  if (!integrityConfigured()) return null;
  const value = b64url(crypto.randomBytes(24));
  challenges.set(value, { hash: crypto.createHash("sha256").update(value).digest(), exp: Date.now() + CHALLENGE_TTL_MS });
  return value;
}

/** Base64 tolérant (alphabet standard ou URL, avec ou sans « = ») : Google renvoie du base64 standard sans rembourrage. */
function decodeHash(s: string): Buffer | null {
  if (!/^[A-Za-z0-9+/_=-]{20,100}$/.test(s)) return null;
  const norm = s.replaceAll("-", "+").replaceAll("_", "/");
  const buf = Buffer.from(norm + "=".repeat((4 - (norm.length % 4)) % 4), "base64");
  return buf.length === 32 ? buf : null;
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

/** Jeton vérifié auprès de Google Play Integrity avec la clé d'API serveur (jamais présente dans l'application). */
export async function verifyIntegrityToken(token: string): Promise<IntegrityVerdict> {
  const url = `https://playintegrity.googleapis.com/v1/${encodeURIComponent(INTEGRITY_PACKAGE)}:decodeIntegrityToken?key=${encodeURIComponent(INTEGRITY_KEY)}`;
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), 6000);
  try {
    const r = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ integrityToken: token }),
      signal: ctl.signal
    });
    const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    const payload = (j["tokenPayloadExternal"] ?? {}) as Record<string, unknown>;
    const request = (payload["requestDetails"] ?? {}) as Record<string, unknown>;
    const app = (payload["appIntegrity"] ?? {}) as Record<string, unknown>;
    const device = (payload["deviceIntegrity"] ?? {}) as Record<string, unknown>;
    const verdicts = Array.isArray(device["deviceRecognitionVerdict"]) ? device["deviceRecognitionVerdict"].map(String) : [];
    const message = typeof (j["error"] as Record<string, unknown> | undefined)?.["message"] === "string"
      ? (j["error"] as Record<string, unknown>)["message"] as string : "";
    return {
      requestHash: typeof request["requestHash"] === "string" ? request["requestHash"] : undefined,
      packageName: typeof app["packageName"] === "string" ? app["packageName"] : undefined,
      certificates: Array.isArray(app["certificateSha256Digest"]) ? app["certificateSha256Digest"].map(String) : [],
      meetsDevice: verdicts.includes("MEETS_DEVICE_INTEGRITY"),
      meetsBasic: verdicts.includes("MEETS_BASIC_INTEGRITY"),
      error: r.ok ? undefined : `HTTP ${r.status} ${message}`.trim()
    };
  } catch {
    return { certificates: [], meetsDevice: false, meetsBasic: false, error: "Google Play Integrity injoignable" };
  } finally {
    clearTimeout(to);
  }
}

export interface ExchangeResult { status: number; msg: string; token?: string; expiresAt?: number }

/** Échange d'un défi contre une session ; le défi est consommé même si la vérification échoue. */
export async function exchange(body: unknown, verify: (token: string) => Promise<IntegrityVerdict> = verifyIntegrityToken, now = Date.now()): Promise<ExchangeResult> {
  if (!integrityConfigured()) return { status: 503, msg: "Play Integrity non configuré sur ce serveur" };
  const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
  const challenge = typeof b["challenge"] === "string" ? b["challenge"] : "";
  const token = typeof b["integrityToken"] === "string" ? b["integrityToken"] : "";
  if (!challenge || !token || token.length > 10_000) return { status: 400, msg: "Demande invalide" };
  const held = challenges.get(challenge);
  if (!held || held.exp < now) return { status: 400, msg: "Défi inconnu ou expiré" };
  challenges.delete(challenge);
  const verdict = await verify(token);
  if (verdict.error) return { status: 502, msg: "Vérification Google indisponible : " + verdict.error.slice(0, 120) };
  const hash = decodeHash(verdict.requestHash ?? "");
  if (!hash || !crypto.timingSafeEqual(hash, held.hash)) return { status: 400, msg: "Empreinte du défi invalide" };
  if (verdict.packageName !== INTEGRITY_PACKAGE) return { status: 403, msg: "Application non reconnue" };
  if (INTEGRITY_CERTS.length && !verdict.certificates.some(c => INTEGRITY_CERTS.includes(c.toLowerCase()))) {
    return { status: 403, msg: "Certificat de signature non reconnu" };
  }
  if (!(verdict.meetsDevice || (INTEGRITY_ACCEPT_BASIC && verdict.meetsBasic))) return { status: 403, msg: "Intégrité de l'appareil non vérifiée" };
  const session = b64url(crypto.randomBytes(32));
  const expiresAt = now + INTEGRITY_SESSION_S * 1000;
  sessions.set(session, expiresAt);
  return { status: 200, msg: "Session ouverte", token: session, expiresAt };
}

/** true si l'en-tête « Authorization: Bearer … » porte une session encore valable. */
export function sessionValid(bearer: string | null, now = Date.now()): boolean {
  if (!integrityConfigured()) return false;
  if (typeof bearer !== "string") return false;
  const m = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(bearer.trim());
  if (!m) return false;
  const exp = sessions.get(m[1]);
  return typeof exp === "number" && exp > now;
}

export const integrityStatus = (): Record<string, unknown> =>
  ({ active: integrityConfigured(), defis_en_attente: challenges.size, sessions: sessions.size, exige_cts: INTEGRITY_REQUIRED });

// François SIROUX
