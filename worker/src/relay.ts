/**
 * Durable Object « RelayState » : un seul exemplaire par compte (« kumm »), qui collecte la CTS à intervalle régulier
 * (alarme de 30 s par défaut) quel que soit le nombre de visiteurs, garde la photo du réseau en mémoire et répond aux
 * requêtes du Worker. L'état durable (quais appris, arrêts, ponctualité, prévisions) vit dans SQLite (ctx.storage.sql).
 */
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import { settings, type Settings } from "./config";
import { CtsClient, describeError, type CtsResult } from "./cts";
import { parseEstimatedTimetable, Realtime } from "./realtime";
import { parseGeneralMessages, type TrafficMessage } from "./messages";
import { parkingsRelais, velhop, type PoiItem } from "./poi";
import { bikeForecast, Forecaster, parkForecast } from "./forecast";
import { PunctualityStore } from "./punctuality";
import { vehiclesAt } from "./vehicles";
import { widgetData } from "./widgets";
import { bearerToken, exchangeIntegrity, IntegrityStore, INTEGRITY_SCHEMA, integrityConfigured, verifyIntegrityToken } from "./integrity";
import { ReportsStore, REPORTS_SCHEMA } from "./reports";
import { tripAt, tripById } from "./trips";
import { AlertsStore, ALERTS_SCHEMA } from "./alerts";
import { ArrivalsStore, ARRIVALS_SCHEMA } from "./arrivals";
import { fcmConfigured } from "./fcm";
import type { Sql } from "./sql";

interface Collected<T> { at: number; value: T }

const freshOf = <T>(c: Collected<T> | undefined, now: number, maxAgeMs = 90_000): T | undefined =>
  c && now - c.at < maxAgeMs ? c.value : undefined;

/** Empreinte 32 bits (FNV-1a) : détecte un changement de la liste des arrêts sans la comparer en entier. */
function hash32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

export class RelayState extends DurableObject<Env> {
  private s: Settings;
  private sql: Sql;
  private rt: Realtime;
  private cts: CtsClient;
  private punctuality: PunctualityStore;
  private fcVelhop: Forecaster;
  private fcPr: Forecaster;
  private integrity: IntegrityStore;
  private reports: ReportsStore;
  private alerts: AlertsStore;
  private arrivals: ArrivalsStore;

  private traffic?: Collected<CtsResult>;
  private trafficItems: TrafficMessage[] = [];
  private parking?: Collected<PoiItem[]>;
  private velhopData?: Collected<PoiItem[]>;

  private nextPoi = 0;
  private nextForecast = 0;
  private discoveryAt = 0;
  private discoveryFailedAt = 0;
  private stopHash = 0;
  private collecting?: Promise<void>;
  private startedAt = Date.now();
  private requests = 0;
  /** Dernière tentative de collecte (pour ne pas marteler la CTS si une alarme a été manquée). */
  private lastAttemptAt = 0;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.s = settings(env);
    this.sql = ctx.storage.sql as unknown as Sql;
    this.rt = new Realtime(this.s.etPollS, this.s.staleRealtimeS);
    this.cts = new CtsClient(this.s);
    this.punctuality = new PunctualityStore(this.sql);
    this.fcVelhop = new Forecaster(this.sql, "velhop");
    this.fcPr = new Forecaster(this.sql, "pr");
    this.integrity = new IntegrityStore(this.sql);
    this.reports = new ReportsStore(this.sql);
    this.alerts = new AlertsStore(this.sql, this.s);
    this.arrivals = new ArrivalsStore(this.sql, this.s);
    ctx.blockConcurrencyWhile(async () => { this.initSchema(); this.loadPersisted(); });
  }

  private initSchema(): void {
    const stmts = [
      "CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
      "CREATE TABLE IF NOT EXISTS quay (code TEXT PRIMARY KEY, modes TEXT NOT NULL, lines TEXT NOT NULL)",
      "CREATE TABLE IF NOT EXISTS stop_alias (alias TEXT NOT NULL, code TEXT NOT NULL, PRIMARY KEY (alias, code))",
      "CREATE TABLE IF NOT EXISTS stop_pos (code TEXT PRIMARY KEY, lat REAL NOT NULL, lon REAL NOT NULL)",
      "CREATE TABLE IF NOT EXISTS punctuality (day TEXT NOT NULL, key TEXT NOT NULL, n INTEGER NOT NULL, delay_s INTEGER NOT NULL, late INTEGER NOT NULL, early INTEGER NOT NULL, PRIMARY KEY (day, key))",
      "CREATE TABLE IF NOT EXISTS fc_avg (kind TEXT NOT NULL, id TEXT NOT NULL, k TEXT NOT NULL, n INTEGER NOT NULL, a REAL NOT NULL, b REAL NOT NULL, zero REAL NOT NULL, PRIMARY KEY (kind, id, k))",
      "CREATE TABLE IF NOT EXISTS fc_now (kind TEXT NOT NULL, id TEXT NOT NULL, a REAL NOT NULL, b REAL NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (kind, id))",
      ...INTEGRITY_SCHEMA,
      ...REPORTS_SCHEMA,
      ...ALERTS_SCHEMA,
      ...ARRIVALS_SCHEMA,
    ];
    for (const q of stmts) this.sql.exec(q);
  }

  private loadPersisted(): void {
    const meta = new Map(this.sql.exec<{ k: string; v: string }>("SELECT k, v FROM meta").toArray().map(r => [r.k, r.v]));
    this.discoveryAt = Number(meta.get("discovery_at") ?? 0) || 0;
    this.stopHash = Number(meta.get("stop_hash") ?? 0) || 0;
    // échéances gardées en SQLite : un réveil sur une instance neuve (éviction entre deux alarmes) ne les avance pas
    this.nextPoi = Number(meta.get("next_poi") ?? 0) || 0;
    this.nextForecast = Number(meta.get("next_forecast") ?? 0) || 0;
    const aliases = new Map<string, string[]>();
    for (const r of this.sql.exec<{ alias: string; code: string }>("SELECT alias, code FROM stop_alias").toArray()) {
      (aliases.get(r.alias) ?? aliases.set(r.alias, []).get(r.alias)!).push(r.code);
    }
    if (aliases.size) this.rt.aliases = aliases;
    const pos = new Map<string, { lat: number; lon: number }>();
    for (const r of this.sql.exec<{ code: string; lat: number; lon: number }>("SELECT code, lat, lon FROM stop_pos").toArray()) pos.set(r.code, { lat: r.lat, lon: r.lon });
    if (pos.size) this.rt.stopPos = pos;
    this.rt.loadQuays(this.sql.exec<{ code: string; modes: string; lines: string }>("SELECT code, modes, lines FROM quay").toArray());
  }

  /* ---------------- alarme et collecte ---------------- */

  private pollMs(): number { return Math.max(20, this.s.etPollS || 30) * 1000; }

  async alarm(): Promise<void> {
    try {
      await this.ensureCollecting();
      // Alertes push et alertes de passage : après la collecte, sur la même alarme (toutes les 30 s)
      await this.runNotifications(Date.now());
    } catch (e) {
      console.error("Collecte :", describeError(e));
      try { await this.ctx.storage.setAlarm(Date.now() + this.pollMs()); } catch { /* réessai au prochain réveil */ }
    }
  }

  /** Annonce les nouvelles perturbations (FCM) et prévient avant les passages suivis ; sans clé Firebase, ne fait rien. */
  private async runNotifications(now: number): Promise<void> {
    if (!fcmConfigured(this.s)) return;
    try {
      const fresh = freshOf(this.traffic, now);
      await this.alerts.round(fresh ? this.trafficItems : null);
    } catch (e) { console.warn("Alertes trafic :", describeError(e)); }
    try {
      await this.arrivals.round(this.rt, this.alerts, now);
    } catch (e) { console.warn("Alertes de passage :", describeError(e)); }
  }

  /**
   * Premier démarrage ou réveil du Durable Object : collecte immédiate si la photo est absente ou périmée (une alarme
   * manquée ou une instance neuve ne doit pas laisser /api/cts/departures en 503), sinon alarme vérifiée.
   */
  private async ensureStarted(): Promise<void> {
    if (!this.s.live) return;
    const now = Date.now();
    const stale = !this.rt.loadedAt || now - this.rt.loadedAt > (this.s.etPollS + this.s.staleRealtimeS) * 1000;
    if (stale && !this.collecting && now - this.lastAttemptAt > 10_000) { await this.ensureCollecting(); return; }
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(now + this.pollMs());
  }

  private ensureCollecting(): Promise<void> {
    if (!this.collecting) this.collecting = this.collect().finally(() => { this.collecting = undefined; });
    return this.collecting;
  }

  private async collect(): Promise<void> {
    if (!this.s.live) return;
    const now = Date.now();
    this.lastAttemptAt = now;
    try {
      const jobs: Promise<unknown>[] = [];
      if (now - this.discoveryAt >= 50 * 60_000 && now - this.discoveryFailedAt >= 60_000) jobs.push(this.prefetchStops());
      jobs.push(this.refreshRealtime());
      if (this.s.traffic) jobs.push(this.refreshTraffic());
      // Une instance neuve du Durable Object (éviction entre deux alarmes) n'a plus les P+R ni les Vélhop en mémoire :
      // on les recharge tout de suite sans attendre l'échéance, sinon /poi/* répond 503 jusqu'au cycle suivant.
      const poiDue = now >= this.nextPoi || !this.parking || !this.velhopData;
      if (poiDue) {
        this.nextPoi = now + 60_000;
        this.saveMeta("next_poi", this.nextPoi);
        jobs.push(this.refreshParkings(), this.refreshVelhop());
      }
      await Promise.allSettled(jobs);
      // prévisions : un relevé toutes les 10 min (comme les collecteurs Vélhop et P+R d'origine), pas à chaque cycle
      if (now >= this.nextForecast) {
        this.nextForecast = now + 10 * 60_000;
        this.saveMeta("next_forecast", this.nextForecast);
        this.sampleForecasts();
      }
    } finally {
      try { await this.ctx.storage.setAlarm(Date.now() + this.pollMs()); }
      catch (e) { console.error("Alarme :", describeError(e)); }
    }
  }

  private saveMeta(k: string, v: string | number): void {
    this.sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, String(v));
  }

  /** Liste des arrêts (stoppoints-discovery) : alias des codes et positions des quais, gardés en SQLite. */
  private async prefetchStops(): Promise<void> {
    try {
      const r = await this.cts.fetchCts("stoppoints-discovery", "?RequestorRef=" + encodeURIComponent(this.s.requestor), this.s.base);
      if (r.status !== 200) throw new Error("HTTP " + r.status);
      this.discoveryAt = Date.now();
      this.sql.exec("INSERT INTO meta (k, v) VALUES ('discovery_at', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", String(this.discoveryAt));
      const h = hash32(r.body);
      if (h === this.stopHash && this.rt.stopPos.size) return;
      this.rt.setStopIndex(r.body);
      this.stopHash = h;
      this.persistStopIndex();
      this.sql.exec("INSERT INTO meta (k, v) VALUES ('stop_hash', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", String(h));
    } catch (e) {
      this.discoveryFailedAt = Date.now();
      console.warn("Liste des arrêts indisponible :", describeError(e));
    }
  }

  private persistStopIndex(): void {
    const sql = this.sql;
    const run = (): void => {
      sql.exec("DELETE FROM stop_alias");
      for (const [alias, codes] of this.rt.aliases) for (const code of codes) sql.exec("INSERT OR IGNORE INTO stop_alias (alias, code) VALUES (?, ?)", alias, code);
      sql.exec("DELETE FROM stop_pos");
      for (const [code, p] of this.rt.stopPos) sql.exec("INSERT OR REPLACE INTO stop_pos (code, lat, lon) VALUES (?, ?, ?)", code, p.lat, p.lon);
    };
    if (sql.transactionSync) sql.transactionSync(run); else run();
  }

  private async refreshRealtime(): Promise<void> {
    const t0 = Date.now();
    try {
      const r = await this.cts.fetchCts("estimated-timetable", "?RequestorRef=" + encodeURIComponent(this.s.requestor), this.s.base);
      const t1 = Date.now();
      if (r.status !== 200) throw new Error("HTTP " + r.status);
      const parsed = parseEstimatedTimetable(r.body);
      const t2 = Date.now();
      const deltas = this.rt.applyParsed(parsed, t2);
      this.rt.lastError = "";
      this.rt.lastFetchMs = t1 - t0;
      this.rt.lastParseMs = t2 - t1;
      this.rt.lastBytes = r.body.length;
      this.punctuality.record(parsed.list, t2);
      if (deltas.length) {
        const run = (): void => {
          for (const d of deltas) {
            this.sql.exec("INSERT INTO quay (code, modes, lines) VALUES (?, ?, ?) ON CONFLICT(code) DO UPDATE SET modes = excluded.modes, lines = excluded.lines", d.code, d.modes, d.lines);
          }
        };
        if (this.sql.transactionSync) this.sql.transactionSync(run); else run();
      }
    } catch (e) {
      this.rt.markFailure(describeError(e));
      console.warn("Passages CTS indisponibles :", describeError(e));
    }
  }

  private async refreshTraffic(): Promise<void> {
    try {
      const r = await this.cts.fetchCts("general-message", "?RequestorRef=" + encodeURIComponent(this.s.requestor), this.s.base);
      if (r.status !== 200) throw new Error("HTTP " + r.status);
      const items = parseGeneralMessages(r.body);
      this.trafficItems = items;
      this.traffic = { at: Date.now(), value: { status: 200, type: "application/json; charset=utf-8", body: JSON.stringify({ items }) } };
    } catch (e) {
      console.warn("Infos trafic indisponibles :", describeError(e));
    }
  }

  private async refreshParkings(): Promise<void> {
    try {
      const items = await parkingsRelais(this.s, this.cts);
      this.parking = { at: Date.now(), value: items };
    } catch (e) {
      console.warn("P+R indisponibles :", describeError(e));
    }
  }

  private async refreshVelhop(): Promise<void> {
    try {
      const items = await velhop(this.s);
      this.velhopData = { at: Date.now(), value: items };
    } catch (e) {
      console.warn("Vélhop indisponible :", describeError(e));
    }
  }

  private sampleForecasts(): void {
    const now = Date.now();
    try {
      const p = freshOf(this.parking, now);
      if (p?.length) this.fcPr.record(new Map(p.flatMap(x => x.count ? [[x.id, x.count] as [string, [number, number]]] : [])), now);
      else this.fcPr.lastError = "Relevé P+R indisponible";
    } catch (e) { this.fcPr.lastError = describeError(e); }
    try {
      const v = freshOf(this.velhopData, now);
      if (v?.length) this.fcVelhop.record(new Map(v.flatMap(x => x.count ? [[x.id.replace(/^velhop-/, ""), x.count] as [string, [number, number]]] : [])), now);
      else this.fcVelhop.lastError = "Relevé Vélhop indisponible";
    } catch (e) { this.fcVelhop.lastError = describeError(e); }
  }

  /* ---------------- réponses aux requêtes du Worker ---------------- */

  private health(now: number): Record<string, unknown> {
    const paused = this.cts.paused(now), act = freshOf(this.parking, now), vel = freshOf(this.velhopData, now);
    return {
      ok: true, version: this.s.version, minApp: this.s.minAppVersion,
      uptime_s: Math.round((now - this.startedAt) / 1000),
      requetes_relayees: this.requests,
      cts: {
        en_pause: paused.paused, secondes: paused.paused ? paused.seconds : 0, appels_derniere_minute: this.cts.callsLastMinute(now),
        plafond_par_minute: this.s.ctsBudgetPerMin, refuses_plafond: this.cts.budgetRefused, erreurs: this.cts.upstreamErrors,
        arrets_connus: this.rt.aliases.size || null, derniere_erreur: paused.why || null
      },
      reseau_en_memoire: this.rt.status(now),
      infos_trafic: this.traffic ? { age_s: Math.round((now - this.traffic.at) / 1000), messages: this.trafficItems.length } : null,
      poi: { pr_disponible: Boolean(act), velhop_disponible: Boolean(vel) },
      prevision_velhop: this.fcVelhop.status(), prevision_pr: this.fcPr.status(), ponctualite: this.punctuality.status(),
      play_integrity: { active: integrityConfigured(this.s), ...this.integrity.status(now), exige_relais: this.s.integrityRequired },
      signalements: this.reports.status(),
      alertes: this.alerts.status(),
      alertes_passage: this.arrivals.status()
    };
  }

  private jsonOrText(res: CtsResult): Response {
    return new Response(res.body, { status: res.status, headers: { "Content-Type": res.type } });
  }

  private widgetMessages(): Promise<TrafficMessage[]> {
    const t = freshOf(this.traffic, Date.now());
    if (!t) return Promise.reject(new Error("Relevé indisponible"));
    return Promise.resolve(this.trafficItems);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    try { await this.ensureStarted(); } catch (e) { console.error("Démarrage :", describeError(e)); }
    this.requests++;
    const now = Date.now();
    let res: CtsResult;
    try { res = await this.route(request, url, now); }
    catch (e) {
      const msg = describeError(e);
      res = { status: msg.includes("Relevé") ? 503 : 502, type: "text/plain; charset=utf-8", body: msg.includes("Relevé") ? msg : "Service injoignable : " + msg };
    }
    return this.jsonOrText(res);
  }

  private async route(request: Request, url: URL, now: number): Promise<CtsResult> {
    const p = url.pathname, q = url.searchParams;
    const text = (status: number, body: string): CtsResult => ({ status, type: "text/plain; charset=utf-8", body });
    const json = (body: unknown): CtsResult => ({ status: 200, type: "application/json; charset=utf-8", body: JSON.stringify(body) });
    const jsonMsg = (status: number, message: string): CtsResult => ({ status, type: "application/json; charset=utf-8", body: JSON.stringify({ message }) });

    if (p === "/status") return json(this.health(now));

    /* ---------------- alertes push (trafic et passage) ---------------- */
    if (p === "/alerts" || p === "/arrival") {
      let body: unknown;
      try { body = JSON.parse(await request.text()); } catch { return text(400, "Requête invalide"); }
      const enabled = (body as { enabled?: boolean } | null)?.enabled;
      if (p === "/alerts" && !this.s.traffic && enabled !== false) return text(503, "Prochainement disponible");
      if (p === "/arrival" && !this.s.live && enabled !== false) return text(503, "Alertes de passage CTS indisponibles");
      const r = p === "/alerts" ? this.alerts.subscribe(body, now) : this.arrivals.watch(body, now);
      return { status: r.status, type: "application/json; charset=utf-8", body: JSON.stringify({ ok: r.status === 200, message: r.msg }) };
    }

    /* ---------------- signalements des voyageurs (routes internes appelées par le Worker) ---------------- */
    if (p === "/report") {
      let body: unknown;
      try { body = JSON.parse(await request.text()); } catch { return jsonMsg(400, "Requête invalide"); }
      const r = await this.reports.receive(body, request.headers.get("X-Kumm-Ip") ?? "", now);
      return { status: r.status, type: "application/json; charset=utf-8", body: JSON.stringify({ ok: r.status === 200, message: r.msg }) };
    }
    if (p === "/reports") {
      const stop = (q.get("stop") ?? "").slice(0, 40), device = (request.headers.get("X-Kumm-Device") ?? "").slice(0, 64);
      return json({ items: await this.reports.forStop(stop, device, now) });
    }

    /* ---------------- trajet suivi pendant une navigation (détail d'une course) ---------------- */
    if (p === "/trip") {
      const id = q.get("id") ?? "", stop = q.get("stop") ?? "", line = q.get("line") ?? "", dest = q.get("dest") ?? "", to = q.get("to") ?? "";
      const after = Number(q.get("after")) || 0;
      const ok = (s: string): boolean => s.length > 0 && s.length <= 120;
      if (!(ok(id) || (ok(stop) && ok(line) && dest.length <= 120 && to.length <= 120))) return text(400, "Paramètres invalides");
      const pt = (la: string, lo: string): { lat: number; lon: number } | undefined => {
        const lat = Number(q.get(la)), lon = Number(q.get(lo));
        return Number.isFinite(lat) && Number.isFinite(lon) && lat !== 0 ? { lat, lon } : undefined;
      };
      const t = id ? tripById(this.rt, id) : tripAt(this.rt, stop, line, dest, to, after, pt("lat", "lon"), pt("tolat", "tolon"), now);
      return t ? json(t) : { status: 404, type: "application/json; charset=utf-8", body: JSON.stringify({ error: "Trajet introuvable" }) };
    }

    /* ---------------- Play Integrity (routes internes appelées par le Worker) ---------------- */
    if (p === "/integrity/challenge") {
      if (!integrityConfigured(this.s)) return jsonMsg(503, "Play Integrity non configuré sur ce serveur");
      return json({ challenge: await this.integrity.createChallenge(now) });
    }
    if (p === "/integrity/session") {
      let body: unknown;
      try { body = JSON.parse(await request.text()); } catch { return jsonMsg(400, "Requête invalide"); }
      const r = await exchangeIntegrity(body, this.integrity, this.s, token => verifyIntegrityToken(this.s, token), now);
      return { status: r.status, type: "application/json; charset=utf-8", body: JSON.stringify(r.token ? { token: r.token, expiresAt: r.expiresAt } : { message: r.msg }) };
    }
    if (p === "/integrity/check") {
      const token = bearerToken(request.headers.get("Authorization"));
      if (!integrityConfigured(this.s) || !token || !(await this.integrity.sessionValid(token, now))) return jsonMsg(401, "Session d'intégrité requise");
      return json({ ok: true });
    }

    if (p === "/departures") {
      if (!this.s.live) return text(503, "Temps réel CTS indisponible");
      const refs = (q.get("refs") ?? "").split(",").filter(Boolean);
      const snapshot = this.rt.stopMonitoringFromSnapshot(refs, now);
      return snapshot ? { status: 200, type: "application/json; charset=utf-8", body: snapshot } : text(503, "Aucun départ disponible dans le relevé CTS");
    }
    if (p === "/stop-monitoring") {
      if (!this.s.live) return text(503, "Temps réel CTS indisponible");
      const snapshot = this.rt.stopMonitoringFromSnapshot(q.get("ref") ?? "", now);
      return snapshot ? { status: 200, type: "application/json; charset=utf-8", body: snapshot } : text(503, "Aucun départ disponible dans le relevé CTS");
    }
    if (p === "/messages") {
      if (!this.s.traffic) return json({ items: [], available: false, message: "Prochainement disponible" });
      const t = freshOf(this.traffic, now);
      return t ?? text(503, "Relevé indisponible");
    }
    if (p === "/pr") {
      const items = freshOf(this.parking, now);
      return items ? json({ items }) : text(503, "Relevé indisponible");
    }
    if (p === "/velhop") {
      const items = freshOf(this.velhopData, now);
      return items ? json({ items }) : text(503, "Relevé indisponible");
    }
    if (p === "/vehicles") {
      if (!this.rt.snapshotIsCurrent(now)) return text(503, "Positions CTS indisponibles");
      return json({ now, vehicles: vehiclesAt(this.rt, now).vehicles });
    }
    if (p === "/stats") return json(this.punctuality.stats(q.get("line") || null, 30, now));
    if (p === "/forecast") {
      const kind = q.get("kind"), id = q.get("id") ?? "";
      if (kind === "velhop") {
        const f = bikeForecast(this.fcVelhop, id, now);
        return f ? json(f) : text(404, "Station inconnue");
      }
      if (kind === "pr") {
        const f = parkForecast(this.fcPr, id, now);
        return f ? json(f) : text(404, "Parking inconnu");
      }
      return text(400, "Paramètres invalides");
    }
    if (p === "/quay-lines") return json(this.rt.quayLinesJson());
    if (p === "/quay-modes") return json(this.rt.quayModesJson());
    if (p.startsWith("/widget/")) {
      const w = p.slice("/widget/".length);
      if (w === "traffic" && !this.s.traffic) return text(503, "Prochainement disponible");
      return widgetData(w, url, this.rt, this.s.live, () => this.widgetMessages(),
        async kind => (kind === "velhop" ? freshOf(this.velhopData, now) : freshOf(this.parking, now)) ?? []);
    }
    return text(404, "Endpoint inconnu");
  }
}
