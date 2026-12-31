/**
 * Passages en direct de tout le réseau, chargés d'un coup (SIRI « estimated-timetable ») puis redistribués.
 * Le relais appelle la CTS toutes les ET_POLL_S secondes, quel que soit le nombre de visiteurs, et répond aux demandes
 * « stop-monitoring » depuis la mémoire. Les données ne vivent qu'en mémoire du Durable Object (rechargées à chaque réveil).
 */

export interface Visit {
  line: string;
  lineRef: string;
  direction: unknown;
  dest: string;
  stopCode: string;
  stopName: string;
  departure: string;
  arrival?: string;
  time: number;
  realTime: boolean;
  /** passage supprimé (course annulée, ou arrêt non desservi) */
  cancelled?: boolean;
}

/** Une course complète (tous ses arrêts, dans l'ordre) : sert à situer les véhicules */
export interface Course {
  id: string;
  line: string;
  dest: string;
  realTime: boolean;
  /** « tram » ou « bus », d'après la CTS (Extension.VehicleMode) */
  mode: string;
  /** arr, dep : horaires estimés (temps réel) ; aim : horaire prévu (théorique), pour calculer un retard */
  calls: { code: string; name: string; arr: number; dep: number; aim?: number; /** heure estimée par Kumm (arrêt passé sans heure) */ est?: true }[];
  /** départ prévu (horaire théorique, qui ne bouge pas avec les retards) : sert au code du trajet */
  aimed?: number;
  /** sens de la ligne (DirectionRef de la CTS) */
  dir?: string;
}

export interface ParsedTimetable {
  byCode: Map<string, Visit[]>;
  validUntil: string;
  timestamp: string;
  courses: number;
  passages: number;
  list: Course[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/**
 * Suppressions au format SIRI : course entière (Cancellation) ou arrêt non desservi (statut « cancelled »). La CTS n'en
 * publie pas à ce jour (ses courses supprimées disparaissent simplement) ; lues au cas où elle le ferait.
 */
const isCancelledJourney = (jr: Record<string, unknown>): boolean => jr["Cancellation"] === true || jr["Cancellation"] === "true";
const isCancelledCall = (c: Record<string, unknown>): boolean =>
  c["Cancellation"] === true || /cancel/i.test(str(c["DepartureStatus"])) || /cancel/i.test(str(c["ArrivalStatus"]));

/* Arrêts déjà passés : la CTS remplace parfois leur heure par une date bidon (« 0001-01-01T00:00:00 »). Prise telle quelle,
   le véhicule semblait parti en l'an 1 : vitesse absurde, arrêts sautés, puis saut brutal, et un code de trajet faux. */
const MIN_TIME = Date.UTC(2020, 0, 1);
const real = (t: number): boolean => Number.isFinite(t) && t > MIN_TIME;

/** Lit la réponse estimated-timetable : un passage par arrêt desservi, sauf l'arrivée au terminus (on ne peut pas y monter) */
export function parseEstimatedTimetable(body: string): ParsedTimetable {
  const j = JSON.parse(body) as { ServiceDelivery?: { ResponseTimestamp?: string; EstimatedTimetableDelivery?: unknown[] } };
  const map = new Map<string, Visit[]>();
  const list: Course[] = [];
  let courses = 0, passages = 0, until = "";
  let timestamp = str(j.ServiceDelivery?.ResponseTimestamp);
  for (const del of j.ServiceDelivery?.EstimatedTimetableDelivery ?? []) {
    if (!isObj(del)) continue;
    until ||= str(del["ValidUntil"]);
    timestamp ||= str(del["ResponseTimestamp"]);
    for (const frame of Array.isArray(del["EstimatedJourneyVersionFrame"]) ? del["EstimatedJourneyVersionFrame"] : []) {
      if (!isObj(frame)) continue;
      for (const jr of Array.isArray(frame["EstimatedVehicleJourney"]) ? frame["EstimatedVehicleJourney"] : []) {
        if (!isObj(jr) || !Array.isArray(jr["EstimatedCalls"])) continue;
        courses++;
        const calls = jr["EstimatedCalls"];
        const course: Course = {
          id: str(isObj(jr["FramedVehicleJourneyRef"]) ? jr["FramedVehicleJourneyRef"]["DatedVehicleJourneySAERef"] : "") || `${str(jr["LineRef"])}-${courses}`,
          line: str(jr["PublishedLineName"]) || str(jr["LineRef"]), dest: "", realTime: false,
          mode: str(isObj(jr["Extension"]) ? jr["Extension"]["VehicleMode"] : "").toLowerCase(), calls: [],
          ...(jr["DirectionRef"] != null && jr["DirectionRef"] !== "" ? { dir: String(jr["DirectionRef"]) } : {})
        };
        const journeyCancelled = isCancelledJourney(jr);
        let passed = 0;   // arrêts déjà passés en tête de course, sans heure valable
        for (const c of calls) {
          if (!isObj(c) || isCancelledCall(c)) continue;      // arrêt non desservi : ni passage, ni position sur la carte
          const p = (k: string): number => { const t = Date.parse(str(c[k])); return real(t) ? t : NaN; };
          const dep = Number.isNaN(p("ExpectedDepartureTime")) ? p("AimedDepartureTime") : p("ExpectedDepartureTime");
          const arr = Number.isNaN(p("ExpectedArrivalTime")) ? p("AimedArrivalTime") : p("ExpectedArrivalTime");
          const a = Number.isNaN(arr) ? dep : arr, d = Number.isNaN(dep) ? arr : dep;
          if (!str(c["StopPointRef"])) continue;
          if (Number.isNaN(a)) {
            // sans heure : arrêt déjà passé s'il précède tous les arrêts horodatés (heure estimée plus bas), sinon ignoré
            if (course.calls.length === passed) { course.calls.push({ code: str(c["StopPointRef"]), name: str(c["StopPointName"]), arr: NaN, dep: NaN }); passed++; }
            continue;
          }
          const aim = Number.isNaN(p("AimedArrivalTime")) ? p("AimedDepartureTime") : p("AimedArrivalTime");
          if (course.aimed === undefined) { const t = Number.isNaN(p("AimedDepartureTime")) ? p("AimedArrivalTime") : p("AimedDepartureTime"); if (!Number.isNaN(t) && course.calls.length === 0) course.aimed = t; }
          course.calls.push({ code: str(c["StopPointRef"]), name: str(c["StopPointName"]), arr: a, dep: d, ...(Number.isNaN(aim) ? {} : { aim }) });
          course.dest ||= str(c["DestinationName"]);
          if (isObj(c["Extension"]) && c["Extension"]["IsRealTime"] === true) course.realTime = true;
        }
        // arrêts passés sans heure : une minute d'écart chacun avant le premier arrêt horodaté (le véhicule les a déjà quittés)
        if (passed) {
          if (course.calls.length === passed) course.calls = [];
          else { const t0 = course.calls[passed].arr; for (let i = 0; i < passed; i++) { course.calls[i].arr = course.calls[i].dep = t0 - (passed - i) * 60_000; course.calls[i].est = true; } }
        }
        if (course.calls.length >= 2 && !journeyCancelled) list.push(course);   // course supprimée : pas de véhicule
        calls.forEach((c, i) => {
          if (!isObj(c)) return;
          const departure = str(c["ExpectedDepartureTime"]) || str(c["AimedDepartureTime"]);
          if (!departure || (i === calls.length - 1 && jr["IsCompleteStopSequence"] !== false)) return;
          const time = Date.parse(departure), code = str(c["StopPointRef"]);
          if (Number.isNaN(time) || !code) return;
          const ext = isObj(c["Extension"]) ? c["Extension"] : {};
          const v: Visit = {
            line: str(jr["PublishedLineName"]) || str(jr["LineRef"]), lineRef: str(jr["LineRef"]), direction: jr["DirectionRef"],
            dest: str(c["DestinationName"]), stopCode: code, stopName: str(c["StopPointName"]),
            departure, arrival: str(c["ExpectedArrivalTime"]) || undefined, time, realTime: ext["IsRealTime"] === true,
            ...(journeyCancelled || isCancelledCall(c) ? { cancelled: true } : {})
          };
          (map.get(code) ?? map.set(code, []).get(code)!).push(v);
          passages++;
        });
      }
    }
  }
  for (const l of map.values()) l.sort((a, b) => a.time - b.time);
  return { byCode: map, validUntil: until, timestamp, courses, passages, list };
}

export interface StopPos { lat: number; lon: number }

/** Résultat de l'apprentissage des quais lors d'un chargement : quais dont les modes ou lignes ont changé */
export interface QuayDelta { code: string; modes: string; lines: string }

export class Realtime {
  byCode = new Map<string, Visit[]>();
  courses: Course[] = [];
  stopPos = new Map<string, StopPos>();
  /** alias (code demandé par l'application) → codes de quai SIRI */
  aliases = new Map<string, string[]>();
  quayModes = new Map<string, Set<string>>();
  quayLines = new Map<string, Set<string>>();
  /** départ prévu au terminus de chaque course, retenu tant qu'il est connu */
  private startOf = new Map<string, number>();
  loadedAt = 0;
  validUntil = "";
  sourceTimestamp = "";
  lastError = "";
  lastFetchMs = 0;
  lastParseMs = 0;
  lastBytes = 0;
  counts = { courses: 0, passages: 0, quais: 0, chargements: 0, echecs: 0 };

  constructor(private etPollS: number, private staleS: number) {}

  private get freshnessMs(): number { return (this.etPollS + this.staleS) * 1000; }

  /** Charge les quais appris d'une exécution précédente du Durable Object */
  loadQuays(rows: { code: string; modes: string; lines: string }[]): void {
    for (const r of rows) {
      this.quayModes.set(r.code, new Set(r.modes ? r.modes.split("+").filter(Boolean) : []));
      this.quayLines.set(r.code, new Set(r.lines ? r.lines.split("|").filter(Boolean) : []));
    }
  }

  /** Construit la correspondance des codes à partir de la liste des arrêts (stoppoints-discovery) */
  setStopIndex(body: string): void {
    try {
      const list = (JSON.parse(body) as { StopPointsDelivery?: { AnnotatedStopPointRef?: unknown[] } }).StopPointsDelivery?.AnnotatedStopPointRef ?? [];
      const out = new Map<string, Set<string>>();
      const pos = new Map<string, StopPos>();
      const add = (k: string, code: string): void => { if (k) (out.get(k) ?? out.set(k, new Set()).get(k)!).add(code); };
      for (const s of list) {
        if (!isObj(s)) continue;
        const ext = isObj(s["Extension"]) ? s["Extension"] : {};
        const code = str(ext["StopCode"]);
        if (!code) continue;
        const ref = str(s["StopPointRef"]);
        add(code, code);
        add(ref, code);
        add(ref.replace(/_\d+$/, ""), code);
        add(str(ext["LogicalStopCode"]), code);
        const loc = isObj(s["Location"]) ? s["Location"] : {};
        const lat = Number(loc["Latitude"]), lon = Number(loc["Longitude"]);
        if (Number.isFinite(lat) && Number.isFinite(lon) && lat && lon) pos.set(code, { lat, lon });
      }
      if (out.size) this.aliases = new Map([...out].map(([k, v]) => [k, [...v]]));
      if (pos.size) this.stopPos = pos;
    } catch { /* forme inattendue : on garde l'ancienne correspondance */ }
  }

  /** Intègre une photo du réseau (résultat de parseEstimatedTimetable) ; renvoie les quais à enregistrer */
  applyParsed(p: ParsedTimetable, now: number): QuayDelta[] {
    // la CTS retire une course dès son arrivée au terminus : on la garde 45 min, pour savoir quel véhicule y attend
    // la course suivante
    const ids = new Set(p.list.map(c => c.id));
    const recent = this.courses.filter(c => !ids.has(c.id) && c.calls[c.calls.length - 1].arr > now - 45 * 60_000);
    for (const c of recent) this.startOf.delete(c.id);
    // départ prévu au terminus : retenu d'une mise à jour à l'autre (il disparaît quand le premier arrêt est passé)
    for (const c of p.list) {
      const known = this.startOf.get(c.id);
      if (c.aimed !== undefined) this.startOf.set(c.id, c.aimed);
      else if (known !== undefined) c.aimed = known;
      else if (c.calls.length) this.startOf.set(c.id, c.aimed = c.calls[0].dep);
    }
    for (const id of [...this.startOf.keys()]) {
      if (!ids.has(id) && !recent.some(c => c.id === id)) this.startOf.delete(id);   // course terminée
    }
    this.byCode = p.byCode;
    this.courses = [...p.list, ...recent];
    this.validUntil = p.validUntil;
    this.sourceTimestamp = p.timestamp;
    this.loadedAt = now;
    this.counts.courses = p.courses;
    this.counts.passages = p.passages;
    this.counts.quais = p.byCode.size;
    this.counts.chargements++;
    return this.learnQuays(p.list);
  }

  private learnQuays(list: Course[]): QuayDelta[] {
    const touched = new Set<string>();
    const learn = (map: Map<string, Set<string>>, code: string, value: string): void => {
      if (!value) return;
      const set = map.get(code) ?? map.set(code, new Set()).get(code)!;
      if (!set.has(value)) { set.add(value); touched.add(code); }
    };
    for (const c of list) for (const call of c.calls) {
      if (c.mode) learn(this.quayModes, call.code, c.mode);
      if (c.line) learn(this.quayLines, call.code, c.line);
    }
    return [...touched].map(code => ({ code, modes: [...(this.quayModes.get(code) ?? [])].sort().join("+"), lines: [...(this.quayLines.get(code) ?? [])].sort().join("|") }));
  }

  markFailure(message: string): void {
    this.counts.echecs++;
    this.lastError = message;
  }

  snapshotIsCurrent(now = Date.now()): boolean {
    return this.loadedAt > 0 && Date.parse(this.validUntil) > now;
  }

  fresh(now: number): boolean {
    return this.loadedAt > 0 && now - this.loadedAt <= this.freshnessMs;
  }

  private codesFor(refs: string[]): string[] {
    return [...new Set(refs.flatMap(code => this.aliases.get(code) ?? (this.byCode.has(code) ? [code] : [])))];
  }

  /**
   * Réponse « stop-monitoring » construite depuis la photo du réseau, au format SIRI attendu par l'application.
   * null : photo trop ancienne, code inconnu ou aucun passage connu pour cet arrêt.
   */
  stopMonitoringFromSnapshot(ref: string | string[], now = Date.now()): string | null {
    if (!this.loadedAt || now - this.loadedAt > this.freshnessMs) return null;
    const multi = Array.isArray(ref);
    if (multi && !this.snapshotIsCurrent(now)) return null;
    const codes = this.codesFor(multi ? ref : [ref]);
    const visits = codes.flatMap(c => this.byCode.get(c) ?? []).filter(v => v.time > now - 30_000).sort((a, b) => a.time - b.time).slice(0, MAX_VISITS);
    if (!visits.length) return null;
    const ts = this.sourceTimestamp || new Date(this.loadedAt).toISOString();
    return JSON.stringify({
      ServiceDelivery: {
        ResponseTimestamp: ts,
        StopMonitoringDelivery: [{
          version: "2.0", ResponseTimestamp: ts, ValidUntil: this.validUntil || undefined,
          MonitoredStopVisit: visits.map(v => ({
            MonitoringRef: multi ? v.stopCode : ref,
            MonitoredVehicleJourney: {
              LineRef: v.lineRef, PublishedLineName: v.line, DirectionRef: v.direction, DestinationName: v.dest,
              MonitoredCall: {
                StopPointRef: v.stopCode, StopPointName: v.stopName, ExpectedDepartureTime: v.departure, ExpectedArrivalTime: v.arrival,
                ...(!v.realTime ? { AimedDepartureTime: v.departure } : {}), ...(v.cancelled ? { DepartureStatus: "cancelled" } : {})
              },
              Extension: { IsRealTime: v.realTime }
            }
          }))
        }]
      }
    });
  }

  /** Passages à venir pour des codes d'arrêt (codes de l'arrêt et de ses quais, comme dans l'application) */
  upcomingFor(refs: string[], now = Date.now()): WidgetVisit[] | null {
    if (!this.fresh(now)) return null;
    const codes = this.codesFor(refs);
    return codes.flatMap(c => this.byCode.get(c) ?? []).filter(v => v.time > now - 30_000)
      .map(v => ({ line: v.line, dest: v.dest, time: v.time, rt: v.realTime, stopName: v.stopName, ...(v.cancelled ? { cancelled: true } : {}) }));
  }

  /** Arrêt le plus proche (≤ 800 m) qui a encore des passages dans l'heure et demie ; ses quais du même nom sont réunis */
  nearestWithDepartures(lat: number, lon: number, now = Date.now()): { name: string; dist: number; codes: string[] } | null {
    if (!this.fresh(now)) return null;
    const m = (p: StopPos): number => Math.hypot((p.lon - lon) * 111_320 * Math.cos((lat * Math.PI) / 180), (p.lat - lat) * 110_540);
    const near = [...this.stopPos].map(([code, p]) => ({ code, p, d: m(p) })).filter(x => x.d < 800).sort((a, b) => a.d - b.d);
    const soon = (code: string): Visit[] => (this.byCode.get(code) ?? []).filter(v => v.time > now && v.time < now + 90 * 60_000);
    const first = near.find(x => soon(x.code).length);
    if (!first) return null;
    const name = soon(first.code)[0].stopName, key = normName(name);
    const fromFirst = (p: StopPos): number => Math.hypot((p.lon - first.p.lon) * 111_320 * Math.cos((lat * Math.PI) / 180), (p.lat - first.p.lat) * 110_540);
    const codes = near.filter(x => fromFirst(x.p) < 400 && (this.byCode.get(x.code) ?? []).some(v => normName(v.stopName) === key)).map(x => x.code);
    return { name, dist: Math.round(first.d), codes };
  }

  /** Courses et positions des quais, si la photo est assez récente (null sinon) */
  snapshot(now = Date.now()): { courses: Course[]; stopPos: Map<string, StopPos>; at: number } | null {
    if (!this.loadedAt || now - this.loadedAt > this.freshnessMs || !this.stopPos.size) return null;
    return { courses: this.courses, stopPos: this.stopPos, at: this.loadedAt };
  }

  quayLinesJson(): Record<string, string[]> {
    return Object.fromEntries([...this.quayLines].map(([k, v]) => [k, [...v].sort()]));
  }

  quayModesJson(): Record<string, string> {
    return Object.fromEntries([...this.quayModes].map(([k, v]) => [k, [...v].sort().join("+")]));
  }

  /** Pour /health */
  status(now = Date.now()): Record<string, unknown> {
    return {
      actif: this.etPollS > 0, age_s: this.loadedAt ? Math.round((now - this.loadedAt) / 1000) : null, ...this.counts,
      codes_connus: this.aliases.size, arrets_connus: this.stopPos.size, derniere_erreur: this.lastError || null,
      dernier_chargement: { octets: this.lastBytes, attente_ms: this.lastFetchMs, analyse_ms: this.lastParseMs },
      valide_jusqua: this.validUntil || null
    };
  }
}

export interface WidgetVisit { line: string; dest: string; time: number; rt: boolean; cancelled?: boolean; stopName: string }

const MAX_VISITS = 30;
const normName = (s: string): string => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
