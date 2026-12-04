import { Capacitor, registerPlugin } from "@capacitor/core";

/** Protocole provisoire : à adapter au contrat définitif du serveur, sans utiliser de secret côté client. */
export interface IntegrityBridge {
  prepare(input: { cloudProjectNumber: string }): Promise<void>;
  requestToken(input: { requestHash: string }): Promise<{ token: string }>;
}
export interface IntegritySession { token: string; expiresAt: number }
export interface IntegrityTransport {
  challenge(): Promise<string>;
  exchange(input: { challenge: string; integrityToken: string }): Promise<IntegritySession>;
}

const bridge = registerPlugin<IntegrityBridge>("KummIntegrity");

/** L'empreinte doit être recalculée côté serveur sur le défi à usage unique, identiquement octet par octet. */
export async function integrityRequestHash(challenge: string): Promise<string> {
  const bytes = new TextEncoder().encode(challenge);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return btoa(String.fromCharCode(...digest)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** Pas de jeton conservé sur disque ; chaque défi est demandé au serveur et ne doit servir qu'une fois. */
export function createIntegrityClient(native: IntegrityBridge, transport: IntegrityTransport, project: string) {
  let session: IntegritySession | null = null;
  let pending: Promise<IntegritySession> | null = null;
  return {
    peekSession(): IntegritySession | null {
      return session && session.expiresAt > Date.now() + 30_000 ? session : null;
    },
    getSession(): Promise<IntegritySession> {
      if (session && session.expiresAt > Date.now() + 30_000) return Promise.resolve(session);
      if (pending) return pending;
      pending = (async () => {
        await native.prepare({ cloudProjectNumber: project });
        const challenge = await transport.challenge();
        if (!challenge || challenge.length > 4096) throw Error("Défi d'intégrité invalide");
        const requestHash = await integrityRequestHash(challenge);
        const { token } = await native.requestToken({ requestHash });
        if (!token) throw Error("Preuve d'intégrité vide");
        const result = await transport.exchange({ challenge, integrityToken: token });
        if (!result.token || !Number.isFinite(result.expiresAt) || result.expiresAt <= Date.now()) throw Error("Session d'intégrité invalide");
        session = result;
        return result;
      })().finally(() => { pending = null; });
      return pending;
    },
    clearSession(): void { session = null; }
  };
}

/** Exemple JSON provisoire ; les chemins et le format définitif seront définis avec le serveur. */
export function jsonIntegrityTransport(challengeUrl: string, sessionUrl: string): IntegrityTransport {
  const endpoint = (value: string): string => {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) throw Error("URL d'intégrité HTTPS invalide");
    return url.href;
  };
  const challengeEndpoint = endpoint(challengeUrl), sessionEndpoint = endpoint(sessionUrl);
  const post = async (url: string, body: unknown, timeout: number): Promise<unknown> => {
    const response = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body), credentials: "omit", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(timeout) });
    if (!response.ok) throw Error("Service d'intégrité indisponible");
    return response.json();
  };
  return {
    async challenge() {
      const value = await post(challengeEndpoint, {}, 10_000) as { challenge?: unknown };
      if (typeof value?.challenge !== "string") throw Error("Défi d'intégrité invalide");
      return value.challenge;
    },
    async exchange(input) {
      const value = await post(sessionEndpoint, input, 25_000) as { token?: unknown; expiresAt?: unknown };
      if (typeof value?.token !== "string" || typeof value.expiresAt !== "number") throw Error("Session d'intégrité invalide");
      return { token: value.token, expiresAt: value.expiresAt };
    }
  };
}

/** Désactivé tant que les trois paramètres de compilation ne sont pas fournis. */
export function configuredIntegrityClient() {
  if (Capacitor.getPlatform() !== "android") return null;
  if (import.meta.env["VITE_PLAY_INTEGRITY_ENABLED"] !== "1") return null;
  const project = String(import.meta.env["VITE_PLAY_INTEGRITY_PROJECT_NUMBER"] ?? "").trim();
  const challenge = String(import.meta.env["VITE_INTEGRITY_CHALLENGE_URL"] ?? "").trim();
  const session = String(import.meta.env["VITE_INTEGRITY_SESSION_URL"] ?? "").trim();
  if (!/^[1-9][0-9]{0,18}$/.test(project) || !challenge || !session) return null;
  try { return createIntegrityClient(bridge, jsonIntegrityTransport(challenge, session), project); }
  catch { return null; }
}

/** Session facultative ; aucune requête existante n'en dépend pendant la migration. */
export const optionalIntegrity = configuredIntegrityClient();
let retryAfter = 0;
export function prepareOptionalIntegrity(): void {
  if (!optionalIntegrity || optionalIntegrity.peekSession() || Date.now() < retryAfter) return;
  retryAfter = Date.now() + 60_000;
  void optionalIntegrity.getSession().catch(() => { /* l'accès historique reste disponible */ });
}
