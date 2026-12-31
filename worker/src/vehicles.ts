/**
 * Position estimée des trams et bus, calculée à partir des horaires de la photo du réseau (aucun appel à la CTS en plus).
 * Chaque véhicule est situé entre l'arrêt qu'il vient de quitter et le suivant (ou à quai) ; l'application l'anime entre
 * les deux selon l'heure. Ce n'est pas un GPS : un véhicule bloqué entre deux arrêts n'est recalé qu'à la mise à jour
 * suivante. Portage simplifié du serveur Kumm : pas de tracés de ligne (shapes/rails/routes), pas de TER, pas de
 * positions partagées par les voyageurs, pas de détection d'immobilisation ni de décalage appris.
 */
import type { Course, Realtime } from "./realtime";
import { parisTime } from "./time";

/** [latitude, longitude, heure en ms] */
type At = [number, number, number];
type Pt = [number, number];

export interface Vehicle {
  id: string;
  line: string;
  dest: string;
  /** horaires recalés en temps réel par la CTS (sinon théoriques) */
  rt: boolean;
  /** « tram » ou « bus » selon la CTS */
  m: string;
  /** départ et arrivée du tronçon en cours (identiques si le véhicule est à quai) */
  a: At;
  b: At;
  /** direction en degrés (0 = nord) */
  h: number;
  /** prochains arrêts : [nom, heure en ms] */
  next: [string, number][];
  /** code du trajet (« hoeb2610240612 » : terminus, ligne, date, heure de départ prévue) */
  n?: string;
  /** à quai au terminus, en attente du départ de sa prochaine course (a = b = quai et heure de départ) */
  w?: boolean;
  /** vitesse estimée en km/h */
  s?: number;
}

const MAX_LAYOVER = 40 * 60_000;
const plain = (n: string): string => n.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const stopKey = (n: string): string => plain(n).replace(/[^a-z0-9]/g, "");
const pad = (n: number): string => String(n).padStart(2, "0");

/** Code lisible du trajet : terminus + ligne + date + heure de départ prévue (heure de Strasbourg) */
export function tripCode(c: Course): string {
  const t = c.aimed ?? c.calls[0]?.dep;
  if (!t) return "";
  const p = parisTime(t);
  const term = (plain(c.calls[0].name).match(/[a-z0-9]+/g) ?? ["x"]).find(w => w.length > 2) ?? "x";
  return `${term.slice(0, 3)}${plain(c.line).replace(/[^a-z0-9]/g, "")}${String(p.year).slice(-2)}${pad(p.month)}${pad(Number(p.ymd.slice(6, 8)))}${pad(p.hour)}${pad(p.minute)}`;
}

/** Course → course précédente du même véhicule (arrivée au terminus puis départ de la course suivante, même ligne) */
export function buildChains(list: Course[]): Map<string, Course> {
  const prev = new Map<string, Course>(), byLine = new Map<string, Course[]>();
  for (const c of list) if (c.calls.length >= 2) (byLine.get(c.line) ?? byLine.set(c.line, []).get(c.line)!).push(c);
  for (const cs of byLine.values()) {
    cs.sort((a, b) => a.calls[0].dep - b.calls[0].dep);
    const waiting = new Map<string, Course[]>();   // terminus → véhicules arrivés, dans l'ordre d'arrivée
    for (const c of cs) {
      const first = c.calls[0], here = waiting.get(stopKey(first.name)) ?? [];
      const i = here.findIndex(p => { const arr = p.calls[p.calls.length - 1].arr; return arr <= first.dep + 60_000 && first.dep - arr <= MAX_LAYOVER; });
      if (i >= 0) prev.set(c.id, here.splice(i, 1)[0]);
      const last = c.calls[c.calls.length - 1], key = stopKey(last.name);
      (waiting.get(key) ?? waiting.set(key, []).get(key)!).push(c);
      waiting.get(key)!.sort((a, b) => a.calls[a.calls.length - 1].arr - b.calls[b.calls.length - 1].arr);
    }
  }
  return prev;
}

const rad = (d: number): number => (d * Math.PI) / 180;
function heading(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const y = Math.sin(rad(b.lon - a.lon)) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lon - a.lon));
  return Math.round((Math.atan2(y, x) * 180 / Math.PI + 360) % 360);
}

function lengthM(pts: Pt[]): number {
  let m = 0;
  for (let k = 1; k < pts.length; k++) m += Math.hypot((pts[k][1] - pts[k - 1][1]) * 111_320 * Math.cos(rad(pts[k][0])), (pts[k][0] - pts[k - 1][0]) * 110_540);
  return m;
}

const ACCEL: Record<string, number> = { tram: 1.0, bus: 0.9 };
const DWELL_S = 20;

/** Vitesse de croisière estimée sur le tronçon en cours (sans tracé : distance à vol d'oiseau majorée de 20 %) */
function speedNow(line: string, mode: string, calls: { code: string; dep: number; arr: number; p: { lat: number; lon: number } }[], i: number): { s: number } | null {
  void line;
  const acc = ACCEL[mode];
  const last = Math.min(calls.length - 1, i + 3);
  let meters = 0, run = 0, cur = 0;
  for (let k = i; k < last; k++) {
    const a: Pt = [calls[k].p.lat, calls[k].p.lon], b: Pt = [calls[k + 1].p.lat, calls[k + 1].p.lon];
    const m = lengthM([a, b]) * 1.2, t = (calls[k + 1].arr - calls[k].dep) / 1000;
    const dwell = calls[k].arr === calls[k].dep ? Math.min(DWELL_S, t * 0.3) : 0;   // arrêt à quai compté dans l'horaire
    meters += m; run += t - dwell;
    if (k === i) cur = m;
  }
  if (last <= i || run < 20 || cur < 30) return null;
  if (!acc) {
    const secs = (calls[last].arr - calls[i].dep) / 1000;
    return secs >= 30 ? { s: Math.round(Math.min(60, (meters / secs) * 3.6)) } : null;
  }
  const vAvg = Math.min(meters / run, mode === "tram" ? 15 : 13);   // m/s, plafonné (54 / 47 km/h de moyenne)
  const T = cur / vAvg;                                              // durée de roulage sur ce tronçon, à cette moyenne
  // vitesse de croisière vc : distance = vc·T − vc²/acc (accélération et freinage à acc) ; tronçon trop court : profil en triangle
  const disc = acc * acc * T * T - 4 * acc * cur;
  const vc = disc > 0 ? (acc * T - Math.sqrt(disc)) / 2 : (acc * T) / 2;
  return { s: Math.round(Math.min(mode === "tram" ? 70 : 60, vc * 3.6)) };
}

/** Trams et bus de la CTS : position estimée de chaque course en cours (ou à quai au terminus) */
export function vehiclesAt(rt: Realtime, now = Date.now()): { now: number; at: number | null; vehicles: Vehicle[] } {
  const snap = rt.snapshot(now);
  if (!snap) return { now, at: null, vehicles: [] };
  const prevOf = buildChains(snap.courses);
  const out: Vehicle[] = [];
  for (const c of snap.courses) {
    const calls = c.calls.map(k => ({ ...k, p: snap.stopPos.get(k.code) })).filter(k => k.p) as (typeof c.calls[number] & { p: { lat: number; lon: number } })[];
    if (calls.length < 2 || now > calls[calls.length - 1].arr) continue;
    const vno = tripCode(c);
    if (now < calls[0].dep) {
      // pas encore parti : affiché à quai au terminus seulement si le véhicule qui fera cette course y est déjà arrivé
      const p = prevOf.get(c.id);
      if (!p || p.calls[p.calls.length - 1].arr > now) continue;
      const s = calls[0];
      out.push({
        id: c.id, line: c.line, dest: c.dest, rt: c.realTime, m: c.mode,
        a: [s.p.lat, s.p.lon, s.dep], b: [s.p.lat, s.p.lon, s.dep],
        h: heading(s.p, calls[1].p), next: calls.slice(1, 7).map(k => [k.name, k.arr]), w: true, ...(vno ? { n: vno } : {})
      });
      continue;
    }
    for (let i = 0; i < calls.length; i++) {
      const s = calls[i], n = calls[i + 1];
      let a: At | null = null, b: At | null = null, h = 0;
      if (now >= s.arr && now <= s.dep) {
        // à quai
        a = b = [s.p.lat, s.p.lon, s.dep];
        h = n ? heading(s.p, n.p) : (i > 0 ? heading(calls[i - 1].p, s.p) : 0);
      } else if (n && now > s.dep && now < n.arr) {
        a = [s.p.lat, s.p.lon, s.dep];
        b = [n.p.lat, n.p.lon, n.arr];
        h = heading(s.p, n.p);
      }
      if (!a || !b) continue;
      const sp = a !== b ? speedNow(c.line, c.mode, calls, i) : { s: 0 };
      out.push({
        id: c.id, line: c.line, dest: c.dest, rt: c.realTime, m: c.mode, a, b, h, ...(sp ?? {}),
        next: calls.slice(i + 1, i + 7).map(k => [k.name, k.arr]),
        ...(vno ? { n: vno } : {})
      });
      break;
    }
  }
  return { now, at: snap.at, vehicles: out };
}
