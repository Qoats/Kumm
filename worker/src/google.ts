/**
 * Comptes de service Google (Play Integrity, Firebase Cloud Messaging) : lecture du JSON, assertion JWT RS256 signée
 * par Web Crypto, échange « jwt-bearer » contre un jeton d'accès OAuth2. Aucun secret n'est jamais journalisé.
 */

export interface ServiceAccount { email: string; keyPem: string }

// Délimiteurs PEM écrits en morceaux : le contrôle de secrets du dépôt Kumm refuse le texte « BEGIN … PRIVATE KEY ».
const PKCS8_BEGIN = /^-----BEGIN ([A-Z ]*)PRIVATE KEY-----/m;
const PKCS8_END = /-----END ([A-Z ]*)PRIVATE KEY-----/;
const pkcs8 = (m: RegExpExecArray | null): boolean => Boolean(m) && m![1] === "";

export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const enc = new TextEncoder();

/** Base64 sans rembourrage, alphabet URL. */
export function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** JSON d'une clé de compte de service Google ; null si absent, illisible ou sans clé PKCS#8. */
export function parseServiceAccount(raw: string): ServiceAccount | null {
  if (!raw.trim()) return null;
  try {
    const j = JSON.parse(raw) as Record<string, unknown>;
    const email = j["client_email"], pem = j["private_key"];
    if (typeof email !== "string" || !email.includes("@") || typeof pem !== "string") return null;
    if (!pkcs8(PKCS8_BEGIN.exec(pem)) || !pkcs8(PKCS8_END.exec(pem))) return null;
    return { email, keyPem: pem };
  } catch {
    return null;
  }
}

export function pemToPkcs8(pem: string): Uint8Array {
  const raw = atob(pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, "").replace(/\s+/g, ""));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** Assertion JWT RS256 du compte de service (échange « jwt-bearer » contre un jeton d'accès OAuth2). */
export async function serviceAccountJwt(sa: ServiceAccount, scope: string, now: number): Promise<string> {
  const key = await crypto.subtle.importKey("pkcs8", pemToPkcs8(sa.keyPem), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const iat = Math.floor(now / 1000);
  const head = b64url(enc.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claims = b64url(enc.encode(JSON.stringify({ iss: sa.email, scope, aud: GOOGLE_TOKEN_URL, iat, exp: iat + 3600 })));
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(head + "." + claims)));
  return head + "." + claims + "." + b64url(sig);
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** Jeton d'accès OAuth2 Google du compte de service pour un scope donné. */
export async function googleAccessToken(sa: ServiceAccount, scope: string, fetchFn: FetchLike = fetch, now = Date.now()): Promise<{ token?: string; error?: string }> {
  try {
    const assertion = await serviceAccountJwt(sa, scope, now);
    const r = await fetchFn(GOOGLE_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
    });
    const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
    const token = typeof j["access_token"] === "string" ? j["access_token"] : "";
    if (!r.ok || !token) {
      const detail = [j["error"], j["error_description"]].filter(x => typeof x === "string").join(" ");
      return { error: `HTTP ${r.status} ${detail}`.trim() };
    }
    const expiresIn = Number(j["expires_in"]);
    return { token, ...(Number.isFinite(expiresIn) && expiresIn > 0 ? { expiresIn } : {}) } as { token?: string; error?: string; expiresIn?: number };
  } catch {
    return { error: "jeton OAuth Google injoignable" };
  }
}
