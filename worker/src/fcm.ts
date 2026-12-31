/**
 * Notifications push Firebase Cloud Messaging (API HTTP v1) : compte de service Google (secret FCM_SERVICE_ACCOUNT,
 * JSON Firebase → Paramètres → Comptes de service), jeton OAuth2 du scope firebase.messaging mis en cache en mémoire.
 */
import type { Settings } from "./config";
import { googleAccessToken, parseServiceAccount, type FetchLike, type ServiceAccount } from "./google";

const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";

export interface FcmAccount extends ServiceAccount { projectId: string }

/** Clé de compte de service Firebase : courriel, clé privée PKCS#8 et project_id. */
export function parseFcmAccount(raw: string): FcmAccount | null {
  const sa = parseServiceAccount(raw);
  if (!sa) return null;
  try {
    const p = (JSON.parse(raw) as Record<string, unknown>)["project_id"];
    if (typeof p !== "string" || !p.trim()) return null;
    return { ...sa, projectId: p.trim() };
  } catch {
    return null;
  }
}

export const fcmConfigured = (s: Settings): boolean => parseFcmAccount(s.fcmServiceAccount) !== null;

let cached: { key: string; token: string; exp: number } | null = null;

async function accessToken(account: FcmAccount, fetchFn: FetchLike, now: number): Promise<string> {
  const key = account.projectId + "|" + account.email;
  if (cached && cached.key === key && cached.exp > now + 60_000) return cached.token;
  const r = await googleAccessToken(account, FCM_SCOPE, fetchFn, now) as { token?: string; error?: string; expiresIn?: number };
  if (!r.token) throw new Error("authentification Google refusée : " + (r.error ?? "inconnue"));
  cached = { key, token: r.token, exp: now + (r.expiresIn ?? 3600) * 1000 };
  return r.token;
}

export interface PushResult {
  /** notification partie chez Google (ou notifications non configurées : rien à faire) */
  ok: boolean;
  /** jeton FCM désinstallé/invalide : à retirer des abonnements */
  invalidToken?: boolean;
  error?: string;
}

/** Envoie une notification à un téléphone (canal « alertes » de l'application). */
export async function sendPush(
  s: Settings, token: string, title: string, body: string, tag: string, data: Record<string, string> = {},
  fetchFn: FetchLike = fetch, now = Date.now()
): Promise<PushResult> {
  const account = parseFcmAccount(s.fcmServiceAccount);
  if (!account) return { ok: true };
  try {
    const r = await fetchFn(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(account.projectId)}/messages:send`, {
      method: "POST",
      headers: { Authorization: "Bearer " + await accessToken(account, fetchFn, now), "Content-Type": "application/json" },
      body: JSON.stringify({ message: {
        token, notification: { title, body }, data,
        android: { priority: "HIGH", notification: { channel_id: "alertes", icon: "ic_stat_kumm", color: "#136342", tag } },
      } }),
    });
    if (r.ok) return { ok: true };
    const text = await r.text().catch(() => "");
    if (r.status === 404 || /UNREGISTERED|registration-token-not-registered|INVALID_ARGUMENT/.test(text)) return { ok: false, invalidToken: true };
    return { ok: false, error: `HTTP ${r.status} ${text.slice(0, 120)}` };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
