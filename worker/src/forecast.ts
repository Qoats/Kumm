/**
 * Prévision d'occupation (vélos d'une station Vélhop, places libres d'un parking relais) : chaque relevé est ajouté à une
 * moyenne par lieu, type de jour (semaine, samedi, dimanche) et demi-heure. La moyenne suit les dernières semaines
 * (poids plafonné), pour s'adapter aux saisons. La prévision part de la situation actuelle et rejoint peu à peu
 * l'habitude du lieu à l'heure visée. Stocké dans les tables SQLite `fc_avg` et `fc_now` du Durable Object.
 */
import type { Sql } from "./sql";
import { dayType, parisTime } from "./time";

const SLOT = 30 * 60_000;
/** poids maximal d'une moyenne : 3 relevés par demi-heure, environ 4 semaines */
const MAX_N = 12;
/** l'écart à l'habitude constaté maintenant s'efface en environ 1 h */
const DECAY = 60 * 60_000;

/** [relevés, disponible moyen, reste moyen, part du temps à zéro (vide, ou complet pour un parking)] */
type Avg = [number, number, number, number];
const keyOf = (t: number): string => { const c = parisTime(t); return `${dayType(c.dow)}|${c.slot}`; };
const round1 = (x: number): number => Math.round(x * 10) / 10;

export type ForecastKind = "velhop" | "pr";

/** maintenant, puis toutes les 30 min pendant 4 h : disponible (vélos, places libres), reste, part du temps à zéro */
export interface ForecastPoint { t: number; free: number; other: number; zero: number; sure: boolean }

export class Forecaster {
  lastError = "";
  constructor(private sql: Sql, private kind: ForecastKind) {}

  /** Un relevé complet : lieu → [disponible, reste] */
  record(values: Map<string, [number, number]>, t = Date.now()): void {
    const k = keyOf(t);
    const run = (): void => {
      for (const [id, [a, b]] of values) {
        const prev = this.sql.exec<{ n: number; a: number; b: number; zero: number }>(
          "SELECT n, a, b, zero FROM fc_avg WHERE kind = ? AND id = ? AND k = ?", this.kind, id, k).toArray()[0];
        let n: number, av: number, bv: number, zv: number;
        if (prev) {
          n = Math.min(prev.n + 1, MAX_N);
          av = round1(prev.a + (a - prev.a) / n);
          bv = round1(prev.b + (b - prev.b) / n);
          zv = Math.round((prev.zero + ((a === 0 ? 1 : 0) - prev.zero) / n) * 100) / 100;
        } else {
          n = 1; av = round1(a); bv = round1(b); zv = a === 0 ? 1 : 0;
        }
        this.sql.exec(
          "INSERT INTO fc_avg (kind, id, k, n, a, b, zero) VALUES (?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(kind, id, k) DO UPDATE SET n = excluded.n, a = excluded.a, b = excluded.b, zero = excluded.zero",
          this.kind, id, k, n, av, bv, zv);
        this.sql.exec(
          "INSERT INTO fc_now (kind, id, a, b, at) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT(kind, id) DO UPDATE SET a = excluded.a, b = excluded.b, at = excluded.at",
          this.kind, id, a, b, t);
      }
    };
    if (this.sql.transactionSync) this.sql.transactionSync(run); else run();
    this.lastError = "";
  }

  /** Prévision d'un lieu ; null s'il n'a jamais été relevé */
  forecast(id: string, at = Date.now()): ForecastPoint[] | null {
    const rows = this.sql.exec<{ k: string; n: number; a: number; b: number; zero: number }>(
      "SELECT k, n, a, b, zero FROM fc_avg WHERE kind = ? AND id = ?", this.kind, id).toArray();
    const cur = this.sql.exec<{ a: number; b: number; at: number }>(
      "SELECT a, b, at FROM fc_now WHERE kind = ? AND id = ?", this.kind, id).toArray()[0];
    if (!rows.length && !cur) return null;
    const h = new Map<string, Avg>(rows.map(r => [r.k, [r.n, r.a, r.b, r.zero]]));
    const typical = (t: number): Avg | undefined => h.get(keyOf(t));
    const here = typical(at);
    // écart de maintenant à l'habitude, qui s'estompe avec le temps
    const gapA = cur && here && here[0] >= 3 ? cur.a - here[1] : 0, gapB = cur && here && here[0] >= 3 ? cur.b - here[2] : 0;
    const points: ForecastPoint[] = [];
    if (cur) points.push({ t: cur.at, free: cur.a, other: cur.b, zero: cur.a === 0 ? 1 : 0, sure: true });
    for (let t = Math.ceil(at / SLOT) * SLOT; t <= at + 4 * 3600_000; t += SLOT) {
      const m = typical(t);
      if (!m || m[0] < 3) {
        // pas encore assez de relevés à cette heure : on garde la situation actuelle, marquée incertaine
        if (cur) points.push({ t, free: cur.a, other: cur.b, zero: cur.a === 0 ? 1 : 0, sure: false });
        continue;
      }
      const w = Math.exp(-(t - at) / DECAY);
      const total = cur ? cur.a + cur.b : m[1] + m[2];
      const free = Math.max(0, Math.min(total, Math.round(m[1] + gapA * w)));
      const other = Math.max(0, Math.min(total - free, Math.round(m[2] + gapB * w)));
      points.push({ t, free, other, zero: m[3], sure: m[0] >= 6 });
    }
    return points;
  }

  status(): Record<string, unknown> {
    const lieux = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM (SELECT DISTINCT id FROM fc_avg WHERE kind = ?)", this.kind).toArray()[0]?.n ?? 0;
    const last = this.sql.exec<{ m: number | null }>("SELECT MAX(at) AS m FROM fc_now WHERE kind = ?", this.kind).toArray()[0]?.m ?? null;
    return { lieux, dernier_releve: last ? new Date(last).toISOString() : null, erreur: this.lastError || null };
  }
}

export interface BikeForecast {
  /** maintenant, puis toutes les 30 min pendant 4 h */
  points: { t: number; bikes: number; docks: number; empty: number; sure: boolean }[];
}

/** Prévision d'une station (« velhop-123 » ou « 123 ») ; null si elle n'a jamais été relevée */
export function bikeForecast(fc: Forecaster, poiId: string, at = Date.now()): BikeForecast | null {
  const pts = fc.forecast(poiId.replace(/^velhop-/, ""), at);
  return pts ? { points: pts.map(p => ({ t: p.t, bikes: p.free, docks: p.other, empty: p.zero, sure: p.sure })) } : null;
}

/** maintenant, puis toutes les 30 min pendant 4 h : places libres, part du temps où le parking est complet */
export function parkForecast(fc: Forecaster, id: string, at = Date.now()): { points: { t: number; free: number; total: number; full: number; sure: boolean }[] } | null {
  const pts = fc.forecast(id, at);
  return pts ? { points: pts.map(p => ({ t: p.t, free: p.free, total: p.free + p.other, full: p.zero, sure: p.sure })) } : null;
}
