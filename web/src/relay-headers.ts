/** Envoie une session uniquement au relais HTTPS configuré, jamais à une autre origine. */
export function relayRequestInit(input: string, init: RequestInit, relay: string, token: string | null): RequestInit {
  if (!token || !relay) return init;
  try {
    const target = new URL(input), base = new URL(relay);
    if (base.protocol !== "https:" || target.origin !== base.origin ||
      !(target.pathname.startsWith("/api/") || target.pathname.startsWith("/poi/")) || target.pathname.startsWith("/api/integrity/")) return init;
    const headers = new Headers(init.headers);
    if (headers.has("Authorization")) return init;
    headers.set("Authorization", "Bearer " + token);
    return { ...init, headers, redirect: "error" };
  } catch { return init; }
}
