/** Réponses HTTP du relais (mêmes conventions que le serveur Kumm). */

export function textResponse(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8", ...headers } });
}

export function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...headers } });
}

/** Liste de paramètres séparés par des virgules (comme server/widgets.ts) */
export function listParam(v: string | null, max: number): string[] {
  return (v ?? "").split(",").map(s => s.trim()).filter(s => s && s.length <= 40).slice(0, max);
}
