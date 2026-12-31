/**
 * « Prévenez-moi avant le passage » (port de server/arrivals.ts, état en SQLite du Durable Object) : depuis un arrêt,
 * la personne choisit un passage (ligne, direction, heure) et le délai avant lequel être prévenue. Chaque passage est
 * recalé sur les horaires en temps réel (il peut prendre du retard) et une notification part quand il est assez proche.
 * - POST /api/arrival { token, refs, stop, line, dest, at, lead } ; { token, cancel: true, refs, line, dest } pour annuler ;
 * - notifications : Firebase (secret FCM_SERVICE_ACCOUNT), comme les alertes trafic.
 */
import type { Settings } from "./config";
import type { Sql } from "./sql";
import { alertsReady, LINE, TOKEN_FORMAT, type AlertsStore } from "./alerts";
import type { Realtime } from "./realtime";

export const ARRIVALS_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS arrival_watch (k TEXT PRIMARY KEY, token TEXT NOT NULL, refs TEXT NOT NULL, stop TEXT NOT NULL, line TEXT NOT NULL, dest TEXT NOT NULL, at INTEGER NOT NULL, lead INTEGER NOT NULL, created INTEGER NOT NULL)",
];

const REF = /^[A-Za-z0-9:_.\-]{1,40}$/;
const MAX_PER_TOKEN = 5, MAX_TOTAL = 20_000;
const TRACK_MS = 20 * 60_000; // même passage retrouvé s'il a bougé de 20 min au plus (retard, avance)

const keyOf = (token: string, firstRef: string, line: string, dest: string): string => `${token}|${firstRef}|${line}|${dest}`;
const hm = (t: number): string => new Date(t).toLocaleTimeString("fr-FR", { timeZone: "Europe/Paris", hour: "2-digit", minute: "2-digit" });

interface WatchRow { k: string; token: string; refs: string; stop: string; line: string; dest: string; at: number; lead: number; created: number }

export class ArrivalsStore {
  private counts = { envoyees: 0, expirees: 0 };

  constructor(private readonly sql: Sql, private readonly s: Settings) {}

  /** Demande (ou annulation) d'une alerte avant un passage ; renvoie un code HTTP et un message. */
  watch(body: unknown, now = Date.now()): { status: number; msg: string } {
    if (!alertsReady(this.s)) return { status: 503, msg: "Notifications non configurées sur ce serveur" };
    const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
    const token = typeof b["token"] === "string" ? b["token"] : "";
    const refs = Array.isArray(b["refs"]) ? b["refs"].filter((r): r is string => typeof r === "string" && REF.test(r)).slice(0, 20) : [];
    const line = typeof b["line"] === "string" ? b["line"] : "", dest = typeof b["dest"] === "string" ? b["dest"].slice(0, 80) : "";
    if (!TOKEN_FORMAT.test(token) || !refs.length || !LINE.test(line) || !dest) return { status: 400, msg: "Demande invalide" };
    const k = keyOf(token, refs[0], line, dest);
    if (b["cancel"] === true) {
      this.sql.exec("DELETE FROM arrival_watch WHERE k = ?", k);
      return { status: 200, msg: "Annulée" };
    }
    const at = Number(b["at"]), lead = Math.round(Number(b["lead"]));
    if (!Number.isFinite(at) || at < now - 60_000 || at > now + 4 * 3600_000 || !(lead >= 1 && lead <= 30)) return { status: 400, msg: "Heure ou délai invalide" };
    const exists = (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM arrival_watch WHERE k = ?", k).toArray()[0]?.n ?? 0) > 0;
    const mine = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM arrival_watch WHERE token = ?", token).toArray()[0]?.n ?? 0;
    if (mine >= MAX_PER_TOKEN && !exists) return { status: 429, msg: "5 alertes au plus en même temps" };
    const total = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM arrival_watch").toArray()[0]?.n ?? 0;
    if (!exists && total >= MAX_TOTAL) return { status: 503, msg: "Trop d'alertes en cours" };
    const stop = typeof b["stop"] === "string" ? b["stop"].slice(0, 80) : "";
    this.sql.exec(
      "INSERT INTO arrival_watch (k, token, refs, stop, line, dest, at, lead, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(k) DO UPDATE SET refs = excluded.refs, stop = excluded.stop, at = excluded.at, lead = excluded.lead, created = excluded.created",
      k, token, JSON.stringify(refs), stop, line, dest, at, lead, now);
    return { status: 200, msg: "Enregistrée" };
  }

  /** Recale chaque passage suivi sur les horaires en temps réel et prévient quand il est assez proche. */
  async round(rt: Realtime, alerts: AlertsStore, now = Date.now()): Promise<void> {
    const rows = this.sql.exec<WatchRow>("SELECT k, token, refs, stop, line, dest, at, lead, created FROM arrival_watch").toArray();
    for (const w of rows) {
      if (now - w.created > 5 * 3600_000) {
        this.sql.exec("DELETE FROM arrival_watch WHERE k = ?", w.k);
        this.counts.expirees++;
        continue;
      }
      let refs: string[];
      try { const v = JSON.parse(w.refs) as unknown; refs = Array.isArray(v) ? v.filter((r): r is string => typeof r === "string") : []; } catch { refs = []; }
      if (!refs.length) { this.sql.exec("DELETE FROM arrival_watch WHERE k = ?", w.k); this.counts.expirees++; continue; }
      const vs = rt.upcomingFor(refs, now);
      if (!vs) continue; // horaires momentanément indisponibles : on attend
      const v = vs.filter(x => x.line === w.line && x.dest === w.dest && !x.cancelled && Math.abs(x.time - w.at) < TRACK_MS)
        .sort((a, b) => Math.abs(a.time - w.at) - Math.abs(b.time - w.at))[0];
      if (!v) {
        if (now > w.at + 3 * 60_000) { this.sql.exec("DELETE FROM arrival_watch WHERE k = ?", w.k); this.counts.expirees++; }
        continue;
      }
      if (v.time !== w.at) this.sql.exec("UPDATE arrival_watch SET at = ? WHERE k = ?", v.time, w.k);
      const left = Math.round((v.time - now) / 60_000);
      if (v.time - now > w.lead * 60_000) continue;
      this.sql.exec("DELETE FROM arrival_watch WHERE k = ?", w.k);
      const when = left <= 0 ? "arrive maintenant" : `arrive dans ${left} min`;
      try {
        await alerts.notify(w.token, `${w.line} vers ${w.dest} · ${when}`, `${w.stop ? w.stop + " · " : ""}passage à ${hm(v.time)}`, `arr-${w.line}-${refs[0]}`.slice(0, 60), { arrival: w.line });
        this.counts.envoyees++;
      } catch (e) {
        console.warn("Arrivées : envoi impossible :", e instanceof Error ? e.message : e);
      }
    }
  }

  status(): Record<string, unknown> {
    const enCours = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM arrival_watch").toArray()[0]?.n ?? 0;
    return { en_cours: enCours, ...this.counts };
  }
}
