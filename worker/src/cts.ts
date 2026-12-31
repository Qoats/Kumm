/** Appels sortants vers la CTS et les services externes : prudents pour ne pas surcharger les serveurs. */
import type { Settings } from "./config";

export interface CtsResult {
  status: number;
  type: string;
  body: string;
}

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

/** Message lisible, avec la cause réseau (ex. « fetch failed (ECONNRESET) ») */
export function describeError(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const cause = (e as Error & { cause?: { code?: string; message?: string } }).cause;
  const detail = cause?.code ?? cause?.message;
  return detail ? `${e.message} (${detail})` : e.message;
}

const TIMEOUT_MS = 8000;
const PAUSE_MS = 120_000;
const TIMEOUTS_BEFORE_PAUSE = 3;

/** « manual » plutôt que « error » : workerd refuse redirect: "error" sans drapeau de compatibilité ; une 3xx est traitée comme un échec. */
async function fetchOnce(url: string, headers: Record<string, string>, redirect: "follow" | "manual"): Promise<CtsResult> {
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, { headers, signal: ctl.signal, redirect });
    return { status: r.status, type: r.headers.get("content-type") ?? "application/json", body: await r.text() };
  } finally {
    clearTimeout(to);
  }
}

/** Un seul nouvel essai, et seulement après une erreur 5xx (comme server/cts.ts). */
export async function fetchHttp(url: string, headers: Record<string, string>, opts: { redirect?: "follow" | "manual" } = {}): Promise<CtsResult> {
  const redirect = opts.redirect ?? "follow";
  for (let i = 0; i < 2; i++) {
    const r = await fetchOnce(url, headers, redirect);
    if (r.status >= 300 && r.status < 400) throw new Error(`redirection refusée (HTTP ${r.status})`);
    if (r.status >= 500 && i === 0) { await sleep(500); continue; }
    return r;
  }
  throw new Error("inatteignable");
}

/**
 * Client CTS : jeton côté serveur, plafond d'appels par minute, disjoncteur de 2 minutes
 * si la CTS coupe la connexion (une file pleine n'existe pas ici : chaque alarme fait un petit nombre d'appels).
 */
export class CtsClient {
  private blockedUntil = 0;
  private lastFailure = "";
  private timeoutsInARow = 0;
  private callTimes: number[] = [];
  calls = 0;
  budgetRefused = 0;
  upstreamErrors = 0;

  constructor(private s: Settings) {}

  paused(now = Date.now()): { paused: boolean; seconds: number; why: string } {
    const left = this.blockedUntil - now;
    return { paused: left > 0, seconds: Math.ceil(left / 1000), why: this.lastFailure };
  }

  callsLastMinute(now = Date.now()): number {
    const lim = now - 60_000;
    while (this.callTimes.length && this.callTimes[0] < lim) this.callTimes.shift();
    return this.callTimes.length;
  }

  private auth(): string {
    return "Basic " + btoa(this.s.token + ":");
  }

  async fetchCts(name: string, search: string, base?: string): Promise<CtsResult> {
    if (!this.s.live || !this.s.token || (name === "general-message" && !this.s.traffic)) {
      return { status: 503, type: "application/json", body: JSON.stringify({ error: "Données CTS désactivées" }) };
    }
    const p = this.paused();
    if (p.paused) throw new Error(`CTS en pause ${p.seconds} s après une erreur : ${p.why}`);
    if (this.s.ctsBudgetPerMin > 0 && this.callsLastMinute() >= this.s.ctsBudgetPerMin) {
      this.budgetRefused++;
      throw new Error("budget d'appels CTS atteint");
    }
    this.callTimes.push(Date.now());
    this.calls++;
    try {
      const r = await fetchHttp(`${base ?? this.s.base}/${name}${search}`, { Authorization: this.auth(), Accept: "application/json" }, { redirect: "manual" });
      this.timeoutsInARow = 0;
      return r;
    } catch (e) {
      this.upstreamErrors++;
      this.lastFailure = describeError(e);
      const isTimeout = e instanceof Error && e.name === "AbortError";
      if (isTimeout && ++this.timeoutsInARow < TIMEOUTS_BEFORE_PAUSE) throw e;
      this.timeoutsInARow = 0;
      this.blockedUntil = Date.now() + PAUSE_MS;
      console.error(`CTS injoignable (${this.lastFailure}) : pause de ${PAUSE_MS / 1000} s`);
      throw e;
    }
  }

  /** SIRI sous BASE ; les autres services (P+R, vélo…) sous ROOT puis repli sous BASE. */
  async fetchUpstream(name: string, search: string, siriOnly = false): Promise<CtsResult> {
    if (siriOnly) return this.fetchCts(name, search, this.s.base);
    const r = await this.fetchCts(name, search, this.s.root);
    return r.status === 404 ? this.fetchCts(name, search, this.s.base) : r;
  }
}
