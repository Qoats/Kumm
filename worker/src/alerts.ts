/**
 * Alertes trafic par notifications push (port de server/alerts.ts, état en SQLite du Durable Object) : à chaque
 * passage, les infos trafic de la CTS sont comparées à celles déjà vues ; chaque nouvelle perturbation est notifiée aux
 * téléphones abonnés aux lignes concernées (FCM, voir src/fcm.ts).
 * - POST /api/alerts { token, enabled, works, lines } envoyé par l'application ;
 * - clé Firebase : secret FCM_SERVICE_ACCOUNT (compte de service) ; sans elle les alertes sont désactivées (503) ;
 * - état (abonnements, messages déjà annoncés) : tables SQLite alert_sub / alert_seen / alert_meta.
 */
import type { Settings } from "./config";
import type { Sql } from "./sql";
import type { FetchLike } from "./google";
import { parseFcmAccount, sendPush } from "./fcm";
import type { TrafficMessage } from "./messages";

export const ALERTS_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS alert_sub (token TEXT PRIMARY KEY, lines TEXT NOT NULL, works INTEGER NOT NULL, at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS alert_seen (id TEXT PRIMARY KEY)",
  "CREATE TABLE IF NOT EXISTS alert_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
];

export const TOKEN_FORMAT = /^[A-Za-z0-9:_\-]{100,400}$/;
export const LINE = /^[A-Za-z0-9\-]{1,12}$|^\*$/;
const MAX_SUBS = 50_000;
const MAX_PER_ROUND = 5; // au plus 5 nouvelles perturbations annoncées par passage (évite une avalanche)

/** Notifications possibles (clé Firebase présente et lisible) */
export const alertsReady = (s: Settings): boolean => parseFcmAccount(s.fcmServiceAccount) !== null;

interface Sub { token: string; lines: string[]; works: boolean }

export class AlertsStore {
  private counts = { envoyees: 0, echecs: 0, jetons_retires: 0, derniere_erreur: "" };

  constructor(private readonly sql: Sql, private readonly s: Settings, private readonly fetchFn: FetchLike = fetch) {}

  /** Inscription, mise à jour ou désinscription d'un téléphone ; renvoie un code HTTP et un message. */
  subscribe(body: unknown, now = Date.now()): { status: number; msg: string } {
    if (!alertsReady(this.s)) return { status: 503, msg: "Alertes non configurées sur ce serveur" };
    const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
    const token = typeof b["token"] === "string" ? b["token"] : "";
    if (!TOKEN_FORMAT.test(token)) return { status: 400, msg: "Jeton invalide" };
    if (b["enabled"] === false) {
      this.sql.exec("DELETE FROM alert_sub WHERE token = ?", token);
      return { status: 200, msg: "Désinscrit" };
    }
    const lines = Array.isArray(b["lines"]) ? b["lines"].filter((l): l is string => typeof l === "string" && LINE.test(l)).slice(0, 100) : [];
    if (!lines.length) return { status: 400, msg: "Aucune ligne choisie" };
    const exists = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM alert_sub WHERE token = ?", token).toArray()[0]?.n ?? 0;
    const total = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM alert_sub").toArray()[0]?.n ?? 0;
    if (!exists && total >= MAX_SUBS) return { status: 503, msg: "Trop d'abonnés" };
    this.sql.exec(
      "INSERT INTO alert_sub (token, lines, works, at) VALUES (?, ?, ?, ?) ON CONFLICT(token) DO UPDATE SET lines = excluded.lines, works = excluded.works, at = excluded.at",
      token, JSON.stringify(lines), b["works"] === true ? 1 : 0, now);
    return { status: 200, msg: "Inscrit" };
  }

  private subs(): Sub[] {
    return this.sql.exec<{ token: string; lines: string; works: number }>("SELECT token, lines, works FROM alert_sub").toArray().map(r => {
      let lines: string[] = [];
      try { const v = JSON.parse(r.lines) as unknown; if (Array.isArray(v)) lines = v.filter((l): l is string => typeof l === "string"); } catch { /* ligne illisible ignorée */ }
      return { token: r.token, lines, works: r.works === 1 };
    });
  }

  /** Envoie une notification ; false si le jeton n'est plus valable (application désinstallée…). */
  async notify(token: string, title: string, body: string, tag: string, data: Record<string, string> = {}): Promise<boolean> {
    const r = await sendPush(this.s, token, title, body, tag, data, this.fetchFn);
    if (r.ok) { this.counts.envoyees++; return true; }
    if (r.invalidToken) return false;
    this.counts.echecs++;
    if (r.error) this.counts.derniere_erreur = r.error;
    return true;
  }

  private push(token: string, m: TrafficMessage): Promise<boolean> {
    const lines = m.lines.slice(0, 4).join(", ");
    const body = [lines ? `Lignes ${lines}` : "", m.period].filter(Boolean).join(" · ") || "Touchez pour voir le détail";
    return this.notify(token, (m.channel === "disruption" ? "Perturbation · " : "Travaux · ") + m.title, body, m.id.slice(0, 60), { msg: m.id });
  }

  /** Annonce une perturbation à tous les abonnés concernés (8 envois en parallèle au plus). */
  private async broadcast(m: TrafficMessage): Promise<void> {
    const targets = this.subs()
      .filter(s => (m.channel === "disruption" || s.works) && (s.lines.includes("*") || m.lines.some(l => s.lines.includes(l))))
      .map(s => s.token);
    for (let i = 0; i < targets.length; i += 8) {
      await Promise.all(targets.slice(i, i + 8).map(async t => {
        try {
          if (!(await this.push(t, m))) {
            this.sql.exec("DELETE FROM alert_sub WHERE token = ?", t);
            this.counts.jetons_retires++;
          }
        } catch (e) {
          this.counts.echecs++;
          this.counts.derniere_erreur = e instanceof Error ? e.message : String(e);
        }
      }));
    }
  }

  /**
   * Compare les infos trafic à celles déjà vues ; annonce les nouvelles perturbations.
   * items = null : relevé indisponible, on ne touche à rien ; items vide alors que des messages étaient connus : panne probable.
   */
  async round(items: TrafficMessage[] | null): Promise<void> {
    if (!alertsReady(this.s) || !items) return;
    const seen = new Set(this.sql.exec<{ id: string }>("SELECT id FROM alert_seen").toArray().map(r => r.id));
    if (!items.length && seen.size) return;
    const ready = (this.sql.exec<{ v: string }>("SELECT v FROM alert_meta WHERE k = 'seen_ready'").toArray()[0]?.v ?? "") === "1";
    if (!ready) {
      // premier passage : tout ce qui est en cours est considéré comme déjà connu
      if (!seen.size) for (const m of items) this.sql.exec("INSERT OR IGNORE INTO alert_seen (id) VALUES (?)", m.id);
      this.sql.exec("INSERT INTO alert_meta (k, v) VALUES ('seen_ready', '1') ON CONFLICT(k) DO UPDATE SET v = excluded.v");
      return;
    }
    const fresh = items.filter(m => !seen.has(m.id));
    for (const m of fresh.slice(0, MAX_PER_ROUND)) {
      this.sql.exec("INSERT OR IGNORE INTO alert_seen (id) VALUES (?)", m.id);
      await this.broadcast(m);
    }
    // on oublie les messages terminés (sinon la liste grandirait sans fin)
    const current = new Set(items.map(m => m.id));
    const freshIds = new Set(fresh.map(f => f.id));
    for (const id of seen) if (!current.has(id) && !freshIds.has(id)) this.sql.exec("DELETE FROM alert_seen WHERE id = ?", id);
  }

  /** Pour /health (aucun jeton n'est affiché) */
  status(): Record<string, unknown> {
    const abonnes = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM alert_sub").toArray()[0]?.n ?? 0;
    return { actives: alertsReady(this.s), abonnes, ...this.counts, derniere_erreur: this.counts.derniere_erreur || null };
  }
}
