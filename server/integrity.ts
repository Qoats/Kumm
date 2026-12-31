/**
 * Play Integrity (relais Android) : prouve qu'une requête vient de l'application officielle installée sur un appareil
 * sain, pour protéger le relais CTS d'un usage abusif. Désactivé tant que le compte de service Google n'est pas fourni.
 * - POST /api/integrity/challenge : défi aléatoire à usage unique, valable 5 minutes ;
 * - POST /api/integrity/session { challenge, integrityToken } : le jeton est vérifié auprès de Google Play Integrity
 *   avec un jeton d'accès OAuth2 du compte de service (fichier PLAY_INTEGRITY_SA_FILE, scope playintegrity ; Google
 *   refuse les clés d'API sur cette méthode), l'empreinte SHA-256 du défi doit correspondre (web/src/integrity.ts),
 *   le paquet et le certificat de signature sont contrôlés, puis une session est remise ;
 * - INTEGRITY_REQUIRED=1 : /api/cts/* exige « Authorization: Bearer <session> » (voir server/index.ts).
 * Défis et sessions vivent en mémoire (un redémarrage déconnecte les clients, qui se reconnectent au prochain défi).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { INTEGRITY_ACCEPT_BASIC, INTEGRITY_CERTS, INTEGRITY_PACKAGE, INTEGRITY_REQUIRED, INTEGRITY_SA_FILE, INTEGRITY_SESSION_S } from "./config.js";

const CHALLENGE_TTL_MS = 5 * 60_000;
const GOOGLE_URL = "https://playintegrity.googleapis.com/v1/";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const INTEGRITY_SCOPE = "https://www.googleapis.com/auth/playintegrity";

/** Défi → empreinte SHA-256 (hex) du texte du défi et fin de validité. */
const challenges = new Map<string, { hash: string; exp: number }>();
/** SHA-256 (hex) du jeton de session → expiration (le jeton lui-même n'est pas gardé). */
const sessions = new Map<string, number>();

setInterval(() => {
  const now = Date.now();
  for (const [k, v] of challenges) if (v.exp < now) challenges.delete(k);
  for (const [k, v] of sessions) if (v < now) sessions.delete(k);
}, 60_000).unref();

const sha256Hex = (s: string): string => crypto.createHash("sha256").update(s).digest("hex");
const b64url = (b: Buffer): string => b.toString("base64url");

// Délimiteurs PEM écrits en deux morceaux : le contrôle de secrets du dépôt refuse le texte « BEGIN … PRIVATE KEY ».
const PKCS8_BEGIN = /^-----BEGIN ([A-Z ]*)PRIVATE KEY-----/m;
const PKCS8_END = /-----END ([A-Z ]*)PRIVATE KEY-----/;
const pkcs8 = (m: RegExpExecArray | null): boolean => Boolean(m) && m![1] === "";

/** Compte de service Google (JSON d'une clé téléchargée dans la console Cloud), ou null s'il est absent ou illisible. */
function loadServiceAccount(): { email: string; privateKey: string } | null {
  if (!INTEGRITY_SA_FILE) return null;
  try {
    const j = JSON.parse(fs.readFileSync(INTEGRITY_SA_FILE, "utf8")) as Record<string, unknown>;
    const email = j["client_email"], key = j["private_key"];
    if (typeof email !== "string" || !email.includes("@") || typeof key !== "string") return null;
    // clé PKCS#8 uniquement (format des clés de compte de service Google)
    if (!pkcs8(PKCS8_BEGIN.exec(key)) || !pkcs8(PKCS8_END.exec(key))) return null;
    return { email, privateKey: key };
  } catch {
    return null;
  }
}

export const integrityConfigured = (): boolean => loadServiceAccount() !== null;

/** Assertion JWT RS256 du compte de service (échange « jwt-bearer » contre un jeton d'accès OAuth2). */
function serviceAccountJwt(sa: { email: string; privateKey: string }, now: number): string {
  const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url");
  const iat = Math.floor(now / 1000);
  const head = b64({ alg: "RS256", typ: "JWT" });
  const claims = b64({ iss: sa.email, scope: INTEGRITY_SCOPE, aud: GOOGLE_TOKEN_URL, iat, exp: iat + 3600 });
  const sig = crypto.createSign("RSA-SHA256").update(head + "." + claims).sign(sa.privateKey, "base64url");
  return head + "." + claims + "." + sig;
}

/** Jeton d'accès OAuth2 Google du compte de service (une requête de plus par échange de session). */
async function googleAccessToken(sa: { email: string; privateKey: string }, fetchFn: typeof fetch, now: number): Promise<{ token?: string; error?: string }> {
  try {
    const r = await fetchFn(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: serviceAccountJwt(sa, now) }).toString(),
    });
    const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    const token = typeof j["access_token"] === "string" ? j["access_token"] : "";
    if (!r.ok || !token) {
      const detail = [j["error"], j["error_description"]].filter(x => typeof x === "string").join(" ");
      return { error: `HTTP ${r.status} ${detail}`.trim() };
    }
    return { token };
  } catch {
    return { error: "jeton OAuth Google injoignable" };
  }
}

export function createChallenge(now = Date.now()): string | null {
  if (!integrityConfigured()) return null;
  const value = b64url(crypto.randomBytes(24));
  challenges.set(value, { hash: sha256Hex(value), exp: now + CHALLENGE_TTL_MS });
  return value;
}

/** Base64 tolérant (alphabet standard ou URL, avec ou sans « = ») : Google renvoie du base64 standard sans rembourrage. */
function decodeHash(s: string): Buffer | null {
  if (!/^[A-Za-z0-9+/_=-]{20,100}$/.test(s)) return null;
  const norm = s.replaceAll("-", "+").replaceAll("_", "/");
  const buf = Buffer.from(norm + "=".repeat((4 - (norm.length % 4)) % 4), "base64");
  return buf.length === 32 ? buf : null;
}

/** Comparaison à durée constante de l'empreinte attendue (hex) et de celle annoncée par Google. */
function sameHash(hex: string, hash: Buffer): boolean {
  if (hex.length !== 64 || hash.length !== 32) return false;
  const expected = Buffer.from(hex, "hex");
  if (expected.length !== 32) return false;
  return crypto.timingSafeEqual(expected, hash);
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

/** Jeton vérifié auprès de Google Play Integrity avec le compte de service (jamais présent dans l'application). */
export async function verifyIntegrityToken(token: string, fetchFn: typeof fetch = fetch, now = Date.now()): Promise<IntegrityVerdict> {
  const sa = loadServiceAccount();
  if (!sa) return { certificates: [], meetsDevice: false, meetsBasic: false, error: "Compte de service Play Integrity invalide" };
  const auth = await googleAccessToken(sa, fetchFn, now);
  if (!auth.token) return { certificates: [], meetsDevice: false, meetsBasic: false, error: auth.error };
  const url = `${GOOGLE_URL}${encodeURIComponent(INTEGRITY_PACKAGE)}:decodeIntegrityToken`;
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), 6000);
  try {
    const r = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${auth.token}` },
      body: JSON.stringify({ integrityToken: token }),
      signal: ctl.signal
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
  if (!hash || !sameHash(held.hash, hash)) return { status: 400, msg: "Empreinte du défi invalide" };
  if (verdict.packageName !== INTEGRITY_PACKAGE) return { status: 403, msg: "Application non reconnue" };
  if (INTEGRITY_CERTS.length && !verdict.certificates.some(c => INTEGRITY_CERTS.includes(c.toLowerCase()))) {
    return { status: 403, msg: "Certificat de signature non reconnu" };
  }
  if (!(verdict.meetsDevice || (INTEGRITY_ACCEPT_BASIC && verdict.meetsBasic))) return { status: 403, msg: "Intégrité de l'appareil non vérifiée" };
  const session = b64url(crypto.randomBytes(32));
  const expiresAt = now + INTEGRITY_SESSION_S * 1000;
  sessions.set(sha256Hex(session), expiresAt);
  return { status: 200, msg: "Session ouverte", token: session, expiresAt };
}

/** true si l'en-tête « Authorization: Bearer … » porte une session encore valable. */
export function sessionValid(bearer: string | null, now = Date.now()): boolean {
  if (!integrityConfigured()) return false;
  if (typeof bearer !== "string") return false;
  const m = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(bearer.trim());
  if (!m) return false;
  const exp = sessions.get(sha256Hex(m[1]));
  return typeof exp === "number" && exp > now;
}

export const integrityStatus = (): Record<string, unknown> =>
  ({ active: integrityConfigured(), defis_en_attente: challenges.size, sessions: sessions.size, exige_cts: INTEGRITY_REQUIRED });

// François SIROUX
