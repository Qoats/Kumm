/**
 * Ponctualité du réseau CTS : à chaque mise à jour du temps réel, chaque tram et bus qui vient de quitter un arrêt est
 * comparé à son horaire prévu (AimedArrivalTime/AimedDepartureTime publiés par la CTS ; les horaires GTFS ne sont pas
 * chargés dans le relais Workers). Seuls des totaux sont gardés, par jour, ligne, type de jour (semaine, samedi, dimanche)
 * et plage horaire : nombre de passages, retard cumulé, passages en retard (> 3 min) et en avance (> 1 min).
 * Gardés 366 jours dans la table SQLite `punctuality`. Aucune donnée de voyageur.
 * GET /api/stats : toutes les lignes ; /api/stats?line=B : détail d'une ligne par type de jour et plage horaire.
 */
import type { Course } from "./realtime";
import type { Sql } from "./sql";
import { band, dayType, parisTime } from "./time";

const KEEP_DAYS = 366, LATE = 180_000, EARLY = -60_000, MAX_DELAY = 3600_000;

/** [passages, retard cumulé (s), en retard, en avance] */
type Tally = [number, number, number, number];

interface Sum { n: number; avg: number; late: number; early: number; onTime: number }
const sum = (ts: Tally[]): Sum => {
  const n = ts.reduce((a, t) => a + t[0], 0);
  const s = ts.reduce((a, t) => a + t[1], 0), l = ts.reduce((a, t) => a + t[2], 0), e = ts.reduce((a, t) => a + t[3], 0);
  return { n, avg: n ? Math.round(s / n) : 0, late: n ? Math.round((l / n) * 100) : 0, early: n ? Math.round((e / n) * 100) : 0, onTime: n ? Math.round(((n - l - e) / n) * 100) : 0 };
};

export class PunctualityStore {
  private last = 0;
  private prunedDay = "";

  constructor(private sql: Sql) {}

  /** Après chaque mise à jour du temps réel : les départs d'arrêt survenus depuis la précédente */
  record(list: Course[], now = Date.now()): number {
    const from = this.last || now - 30_000;
    this.last = now;
    if (now - from > 10 * 60_000) return 0;          // longue coupure : on ne rattrape pas
    const tallies = new Map<string, { day: string; key: string; t: Tally }>();
    for (const c of list) {
      if (!c.realTime || c.mode === "ter") continue;
      // dernier arrêt quitté dans l'intervalle (un seul par course, pour ne pas compter plusieurs fois un même retard)
      let k = -1;
      for (let i = c.calls.length - 1; i >= 0; i--) { const x = c.calls[i]; if (x.dep > from && x.dep <= now && x.aim !== undefined && !x.est) { k = i; break; } }
      if (k < 0 || k === c.calls.length - 1) continue;
      const call = c.calls[k], delay = call.dep - call.aim!;
      if (Math.abs(delay) > MAX_DELAY) continue;    // horaire mal rapproché
      const ctx = parisTime(call.dep);
      const day = ctx.ymd, key = `${c.line}|${dayType(ctx.dow)}|${band(ctx.slot)}`;
      const full = `${day}\n${key}`;
      const entry = tallies.get(full) ?? { day, key, t: [0, 0, 0, 0] };
      const t = entry.t;
      t[0]++; t[1] += Math.round(delay / 1000); if (delay > LATE) t[2]++; if (delay < EARLY) t[3]++;
      tallies.set(full, entry);
    }
    if (tallies.size) {
      const run = (): void => {
        for (const { day, key, t } of tallies.values()) {
          this.sql.exec(
            "INSERT INTO punctuality (day, key, n, delay_s, late, early) VALUES (?, ?, ?, ?, ?, ?) " +
            "ON CONFLICT(day, key) DO UPDATE SET n = n + excluded.n, delay_s = delay_s + excluded.delay_s, late = late + excluded.late, early = early + excluded.early",
            day, key, t[0], t[1], t[2], t[3]);
        }
        const today = parisTime(now).ymd;
        if (this.prunedDay !== today) {
          this.prunedDay = today;
          this.sql.exec("DELETE FROM punctuality WHERE day < ?", parisTime(now - KEEP_DAYS * 86_400_000).ymd);
        }
      };
      if (this.sql.transactionSync) this.sql.transactionSync(run); else run();
    }
    return tallies.size;
  }

  /** Ponctualité sur les `daysBack` derniers jours : toutes les lignes, ou une ligne détaillée */
  stats(line: string | null, daysBack = 30, now = Date.now()): unknown {
    const oldest = parisTime(now - daysBack * 86_400_000).ymd;
    const rows = this.sql.exec<{ day: string; key: string; n: number; delay_s: number; late: number; early: number }>(
      "SELECT day, key, n, delay_s, late, early FROM punctuality WHERE day >= ? ORDER BY day", oldest).toArray();
    const since = rows.length ? rows.reduce((m, r) => (r.day < m ? r.day : m), rows[0].day) : null;
    const pick: [string, Tally][] = rows.map(r => [r.key, [r.n, r.delay_s, r.late, r.early]]);
    if (!line) {
      const byLine = new Map<string, Tally[]>();
      for (const [k, t] of pick) { const l = k.split("|")[0]; (byLine.get(l) ?? byLine.set(l, []).get(l)!).push(t); }
      return { since, days: daysBack, lines: [...byLine].map(([l, ts]) => ({ line: l, ...sum(ts) })).filter(x => x.n >= 20).sort((a, b) => b.onTime - a.onTime) };
    }
    const mine = pick.filter(([k]) => k.split("|")[0] === line);
    const group = (f: (k: string) => string): Record<string, Sum> => {
      const g = new Map<string, Tally[]>();
      for (const [k, t] of mine) { const x = f(k); (g.get(x) ?? g.set(x, []).get(x)!).push(t); }
      return Object.fromEntries([...g].map(([x, ts]) => [x, sum(ts)]));
    };
    return { since, days: daysBack, line, all: sum(mine.map(([, t]) => t)), byDay: group(k => k.split("|")[1]), byBand: group(k => k.split("|")[1] + "|" + k.split("|")[2]) };
  }

  status(): Record<string, unknown> {
    const jours = this.sql.exec<{ n: number }>("SELECT COUNT(DISTINCT day) AS n FROM punctuality").toArray()[0]?.n ?? 0;
    return { jours };
  }
}
