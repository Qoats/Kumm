/**
 * Signalements des voyageurs, à un arrêt (port de server/reports.ts, état en SQLite du Durable Object) : ascenseur ou
 * escalator en panne, distributeur de titres hors service, écran d'information éteint, véhicule bondé, arrêt dégradé.
 * Aucun texte libre (rien à modérer, rien de personnel) :
 * - un signalement n'est montré qu'une fois confirmé par au moins 2 appareils différents ;
 * - chacun peut répondre « toujours vrai » (prolonge) ou « c'est réglé » ; 2 « réglé » de plus que de « toujours vrai »
 *   le retirent ;
 * - il s'efface seul (30 min pour un véhicule bondé, 12 h pour un écran, 48 h pour le reste), sauf s'il est reconfirmé ;
 * - appareils reconnus par un identifiant tiré au hasard dans l'application, haché (jamais gardé en clair) ; au plus
 *   20 envois par heure et par appareil, et 40 par adresse IP (compteurs en mémoire, non persistés).
 * POST /api/report { stop, kind, device, vote? } ; GET /api/reports?stop=ID (en-tête X-Kumm-Device).
 */
import type { Sql } from "./sql";

export const REPORTS_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS report (stop TEXT NOT NULL, kind TEXT NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL, PRIMARY KEY (stop, kind))",
  "CREATE TABLE IF NOT EXISTS report_vote (stop TEXT NOT NULL, kind TEXT NOT NULL, who TEXT NOT NULL, vote TEXT NOT NULL, PRIMARY KEY (stop, kind, who))",
];

/** Durée de vie d'un signalement (ms) par type */
export const REPORT_KINDS: Record<string, number> = {
  lift: 48 * 3600_000, ticket: 48 * 3600_000, screen: 12 * 3600_000, crowd: 30 * 60_000, damage: 48 * 3600_000,
};
const MIN_CONFIRM = 2, PER_HOUR = 20, PER_IP_HOUR = 40, MAX_STOPS = 5000;
const STOP = /^[\w:.\- ]{1,40}$/, DEVICE = /^[a-f0-9]{16,64}$/i;
/** Noms de clés hérités (constructor, __proto__, prototype) refusés par prudence. */
const SAFE_STOP = (s: string): boolean => STOP.test(s) && s !== "constructor" && s !== "__proto__" && s !== "prototype";

const enc = new TextEncoder();
async function hashOf(device: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode("kumm-report|" + device)));
  let hex = "";
  for (const b of digest) hex += b.toString(16).padStart(2, "0");
  return hex.slice(0, 16);
}

export interface ReportItem { kind: string; since: number; n: number; mine: boolean; shown: boolean }
export interface ReportResult { status: number; msg: string }

export class ReportsStore {
  /** Envois récents par appareil haché ou adresse IP (en mémoire : un redémarrage de l'isolat les oublie). */
  private sent = new Map<string, number[]>();
  private stats = { recus: 0, refuses: 0 };

  constructor(private readonly sql: Sql) {}

  /** Retire les signalements expirés ou réglés. */
  private prune(now: number): void {
    const rows = this.sql.exec<{ stop: string; kind: string; last: number }>("SELECT stop, kind, last FROM report").toArray();
    for (const r of rows) {
      const ttl = Object.hasOwn(REPORT_KINDS, r.kind) ? REPORT_KINDS[r.kind] : undefined;
      const v = this.sql.exec<{ yes: number | null; no: number | null }>(
        "SELECT SUM(vote = 'yes') AS yes, SUM(vote = 'no') AS no FROM report_vote WHERE stop = ? AND kind = ?", r.stop, r.kind).toArray()[0];
      const yes = v?.yes ?? 0, no = v?.no ?? 0;
      if (ttl === undefined || now - r.last >= ttl || no - yes >= MIN_CONFIRM) {
        this.sql.exec("DELETE FROM report WHERE stop = ? AND kind = ?", r.stop, r.kind);
        this.sql.exec("DELETE FROM report_vote WHERE stop = ? AND kind = ?", r.stop, r.kind);
      }
    }
  }

  private exists(stop: string, kind: string): boolean {
    return this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM report WHERE stop = ? AND kind = ?", stop, kind).toArray()[0]?.n > 0;
  }

  async receive(body: unknown, ip: string, now = Date.now()): Promise<ReportResult> {
    const b = (typeof body === "object" && body ? body : {}) as Record<string, unknown>;
    const stop = String(b["stop"] ?? ""), kind = String(b["kind"] ?? ""), device = String(b["device"] ?? ""), vote = b["vote"];
    if (!SAFE_STOP(stop) || !Object.hasOwn(REPORT_KINDS, kind) || !DEVICE.test(device) || (vote !== undefined && vote !== "yes" && vote !== "no")) {
      this.stats.refuses++;
      return { status: 400, msg: "Signalement invalide" };
    }
    const who = await hashOf(device), byIp = "ip|" + ip;
    const recent = (list: number[] | undefined): number[] => (list ?? []).filter(t => now - t < 3600_000);
    const times = recent(this.sent.get(who)), ipTimes = recent(this.sent.get(byIp));
    if (times.length >= PER_HOUR || ipTimes.length >= PER_IP_HOUR) {
      this.stats.refuses++;
      return { status: 429, msg: "Trop de signalements : réessayez plus tard" };
    }
    times.push(now); ipTimes.push(now);
    this.sent.set(who, times); this.sent.set(byIp, ipTimes);
    if (this.sent.size > 20_000) for (const [k, v] of this.sent) if (now - v[v.length - 1] >= 3600_000) this.sent.delete(k);

    this.prune(now);
    if (!this.exists(stop, kind)) {
      if (vote === "no") return { status: 200, msg: "Rien à retirer" };
      const stops = this.sql.exec<{ n: number }>("SELECT COUNT(DISTINCT stop) AS n FROM report").toArray()[0]?.n ?? 0;
      if (stops >= MAX_STOPS) return { status: 503, msg: "Signalements indisponibles" };
      this.sql.exec("INSERT INTO report (stop, kind, first, last) VALUES (?, ?, ?, ?)", stop, kind, now, now);
    }
    // un appareil ne compte qu'une fois, dans un seul camp ; « toujours vrai » prolonge le signalement
    this.sql.exec("DELETE FROM report_vote WHERE stop = ? AND kind = ? AND who = ?", stop, kind, who);
    this.sql.exec("INSERT INTO report_vote (stop, kind, who, vote) VALUES (?, ?, ?, ?)", stop, kind, who, vote === "no" ? "no" : "yes");
    if (vote !== "no") this.sql.exec("UPDATE report SET last = ? WHERE stop = ? AND kind = ?", now, stop, kind);
    this.stats.recus++;
    this.prune(now);
    return { status: 200, msg: "Merci pour votre signalement" };
  }

  /** Signalements d'un arrêt : confirmés (montrés à tous) ; non confirmés seulement à l'appareil qui les a faits (mine). */
  async forStop(stop: string, device: string, now = Date.now()): Promise<ReportItem[]> {
    if (!SAFE_STOP(stop)) return [];
    this.prune(now);
    const who = DEVICE.test(device) ? await hashOf(device) : "";
    const rows = this.sql.exec<{ kind: string; first: number; yes: number | null }>(
      "SELECT r.kind, r.first, (SELECT COUNT(*) FROM report_vote v WHERE v.stop = r.stop AND v.kind = r.kind AND v.vote = 'yes') AS yes FROM report r WHERE r.stop = ? ORDER BY r.first", stop).toArray();
    const out: ReportItem[] = [];
    for (const r of rows) {
      const n = r.yes ?? 0, shown = n >= MIN_CONFIRM;
      const mine = who
        ? (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM report_vote WHERE stop = ? AND kind = ? AND who = ?", stop, r.kind, who).toArray()[0]?.n ?? 0) > 0
        : false;
      if (shown || mine) out.push({ kind: r.kind, since: r.first, n, mine, shown });
    }
    return out;
  }

  status(): Record<string, unknown> {
    const arrets = this.sql.exec<{ n: number }>("SELECT COUNT(DISTINCT stop) AS n FROM report").toArray()[0]?.n ?? 0;
    return { arrets, ...this.stats };
  }
}
