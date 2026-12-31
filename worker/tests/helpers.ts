/** Fixtures et petits utilitaires partagés par les tests (aucun accès réseau). */
import { DatabaseSync } from "node:sqlite";
import type { Sql } from "../src/sql";

/** Adaptateur node:sqlite → interface Sql des Durable Objects (pour tester les requêtes SQL hors Workers). */
export function sqliteSql(db: DatabaseSync): Sql {
  return {
    exec<T>(query: string, ...bindings: unknown[]) {
      const stmt = db.prepare(query);
      const rows = stmt.all(...(bindings as never[])) as T[];
      // node:sqlite renvoie des objets sans prototype : on rétablit des objets ordinaires (deepEqual)
      return { toArray: () => rows.map(r => ({ ...r })) };
    },
    transactionSync<T>(fn: () => T): T {
      db.exec("BEGIN");
      try { const r = fn(); db.exec("COMMIT"); return r; }
      catch (e) { db.exec("ROLLBACK"); throw e; }
    },
  };
}

export const SCHEMA = [
  "CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
  "CREATE TABLE quay (code TEXT PRIMARY KEY, modes TEXT NOT NULL, lines TEXT NOT NULL)",
  "CREATE TABLE stop_alias (alias TEXT NOT NULL, code TEXT NOT NULL, PRIMARY KEY (alias, code))",
  "CREATE TABLE stop_pos (code TEXT PRIMARY KEY, lat REAL NOT NULL, lon REAL NOT NULL)",
  "CREATE TABLE punctuality (day TEXT NOT NULL, key TEXT NOT NULL, n INTEGER NOT NULL, delay_s INTEGER NOT NULL, late INTEGER NOT NULL, early INTEGER NOT NULL, PRIMARY KEY (day, key))",
  "CREATE TABLE fc_avg (kind TEXT NOT NULL, id TEXT NOT NULL, k TEXT NOT NULL, n INTEGER NOT NULL, a REAL NOT NULL, b REAL NOT NULL, zero REAL NOT NULL, PRIMARY KEY (kind, id, k))",
  "CREATE TABLE fc_now (kind TEXT NOT NULL, id TEXT NOT NULL, a REAL NOT NULL, b REAL NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (kind, id))",
  // mêmes tables que src/integrity.ts (INTEGRITY_SCHEMA)
  "CREATE TABLE integrity_challenge (challenge TEXT PRIMARY KEY, hash TEXT NOT NULL, exp INTEGER NOT NULL)",
  "CREATE TABLE integrity_session (id TEXT PRIMARY KEY, exp INTEGER NOT NULL)",
  // mêmes tables que src/reports.ts (REPORTS_SCHEMA)
  "CREATE TABLE report (stop TEXT NOT NULL, kind TEXT NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL, PRIMARY KEY (stop, kind))",
  "CREATE TABLE report_vote (stop TEXT NOT NULL, kind TEXT NOT NULL, who TEXT NOT NULL, vote TEXT NOT NULL, PRIMARY KEY (stop, kind, who))",
  // mêmes tables que src/alerts.ts (ALERTS_SCHEMA) et src/arrivals.ts (ARRIVALS_SCHEMA)
  "CREATE TABLE alert_sub (token TEXT PRIMARY KEY, lines TEXT NOT NULL, works INTEGER NOT NULL, at INTEGER NOT NULL)",
  "CREATE TABLE alert_seen (id TEXT PRIMARY KEY)",
  "CREATE TABLE alert_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
  "CREATE TABLE arrival_watch (k TEXT PRIMARY KEY, token TEXT NOT NULL, refs TEXT NOT NULL, stop TEXT NOT NULL, line TEXT NOT NULL, dest TEXT NOT NULL, at INTEGER NOT NULL, lead INTEGER NOT NULL, created INTEGER NOT NULL)",
];

export function memoryDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  for (const q of SCHEMA) db.exec(q);
  return db;
}

/* ---------- réseau CTS synthétique (28 décembre 2026, heure de Paris) ---------- */

export const STOP_POINTS = JSON.stringify({
  StopPointsDelivery: {
    AnnotatedStopPointRef: [
      { StopPointRef: "HOMF_04", Extension: { StopCode: "412D", LogicalStopCode: "412" }, Location: { Latitude: 48.583, Longitude: 7.745 } },
      { StopPointRef: "HOMF_01", Extension: { StopCode: "412A", LogicalStopCode: "412" }, Location: { Latitude: 48.5835, Longitude: 7.7455 } },
      { StopPointRef: "MSCHO_04", Extension: { StopCode: "414D", LogicalStopCode: "414" }, Location: { Latitude: 48.590, Longitude: 7.750 } },
      { StopPointRef: "OLDP_01", Extension: { StopCode: "900A", LogicalStopCode: "900" }, Location: { Latitude: 48.600, Longitude: 7.760 } },
    ],
  },
});

const p = (iso: string): string => new Date(Date.parse(iso)).toISOString();

/** Journée du 31 décembre 2026 (heure de Paris, UTC+1) */
export const BASE_T = Date.parse("2026-12-31T20:59:00+01:00");

export const TIMETABLE = JSON.stringify({
  ServiceDelivery: {
    ResponseTimestamp: p("2026-12-31T20:58:30+01:00"),
    EstimatedTimetableDelivery: [{
      ValidUntil: p("2026-12-31T20:59:30+01:00"),
      EstimatedJourneyVersionFrame: [{
        EstimatedVehicleJourney: [
          {
            FramedVehicleJourneyRef: { DatedVehicleJourneySAERef: "j1" },
            LineRef: "A", PublishedLineName: "A", DirectionRef: 1,
            Extension: { VehicleMode: "tram" },
            EstimatedCalls: [
              { StopPointRef: "412D", StopPointName: "Homme de Fer", AimedArrivalTime: p("2026-12-31T21:00:00+01:00"), AimedDepartureTime: p("2026-12-31T21:01:00+01:00"), ExpectedArrivalTime: p("2026-12-31T21:00:20+01:00"), ExpectedDepartureTime: p("2026-12-31T21:01:20+01:00"), DestinationName: "Illkirch", Extension: { IsRealTime: true } },
              { StopPointRef: "414D", StopPointName: "Martin Schongauer", AimedArrivalTime: p("2026-12-31T21:04:00+01:00"), AimedDepartureTime: p("2026-12-31T21:04:30+01:00"), ExpectedArrivalTime: p("2026-12-31T21:05:00+01:00"), ExpectedDepartureTime: p("2026-12-31T21:05:30+01:00"), DestinationName: "Illkirch", Extension: { IsRealTime: true } },
              { StopPointRef: "TERM_01", StopPointName: "Terminus", AimedArrivalTime: p("2026-12-31T21:10:00+01:00"), AimedDepartureTime: p("2026-12-31T21:10:00+01:00"), ExpectedArrivalTime: p("2026-12-31T21:10:00+01:00"), ExpectedDepartureTime: p("2026-12-31T21:10:00+01:00"), DestinationName: "Illkirch" },
            ],
          },
          {
            FramedVehicleJourneyRef: { DatedVehicleJourneySAERef: "j2" },
            LineRef: "40", PublishedLineName: "40", DirectionRef: 0,
            Extension: { VehicleMode: "bus" },
            EstimatedCalls: [
              { StopPointRef: "900A", StopPointName: "Ancien arrêt" },
              { StopPointRef: "412A", StopPointName: "Homme de Fer", AimedArrivalTime: p("2026-12-31T22:00:00+01:00"), AimedDepartureTime: p("2026-12-31T22:00:00+01:00"), ExpectedArrivalTime: p("2026-12-31T21:59:00+01:00"), ExpectedDepartureTime: p("2026-12-31T22:00:00+01:00"), DestinationName: "Unterelsau" },
              { StopPointRef: "TERM_02", StopPointName: "Unterelsau", AimedArrivalTime: p("2026-12-31T22:15:00+01:00"), AimedDepartureTime: p("2026-12-31T22:15:00+01:00"), ExpectedDepartureTime: p("2026-12-31T22:15:00+01:00"), DestinationName: "Unterelsau" },
            ],
          },
          {
            FramedVehicleJourneyRef: { DatedVehicleJourneySAERef: "j3" },
            LineRef: "C", PublishedLineName: "C", DirectionRef: 0, Cancellation: true,
            Extension: { VehicleMode: "tram" },
            EstimatedCalls: [
              { StopPointRef: "412D", StopPointName: "Homme de Fer", ExpectedDepartureTime: p("2026-12-31T21:20:00+01:00"), DestinationName: "Neudorf" },
              { StopPointRef: "TERM_03", StopPointName: "Neudorf", ExpectedDepartureTime: p("2026-12-31T21:30:00+01:00"), DestinationName: "Neudorf" },
            ],
          },
          {
            FramedVehicleJourneyRef: { DatedVehicleJourneySAERef: "j4" },
            LineRef: "B", PublishedLineName: "B", DirectionRef: 2,
            Extension: { VehicleMode: "tram" },
            EstimatedCalls: [
              { StopPointRef: "412A", StopPointName: "Homme de Fer", ExpectedDepartureTime: p("2026-12-31T21:15:00+01:00"), DestinationName: "Wacken" },
              { StopPointRef: "414D", StopPointName: "Martin Schongauer", ExpectedDepartureTime: p("2026-12-31T21:25:00+01:00"), DepartureStatus: "cancelled", DestinationName: "Wacken" },
              { StopPointRef: "TERM_04", StopPointName: "Wacken", ExpectedDepartureTime: p("2026-12-31T21:35:00+01:00"), DestinationName: "Wacken" },
            ],
          },
        ],
      }],
    }],
  },
});

export const MESSAGES = JSON.stringify({
  ServiceDelivery: {
    GeneralMessageDelivery: [{
      InfoMessage: [
        {
          InfoMessageIdentifier: "m-disruption",
          InfoChannelRef: "Disruption",
          RecordedAtTime: p("2026-12-31T08:00:00+01:00"),
          Content: {
            ImpactStartDateTime: p("2026-12-31T05:00:00+01:00"),
            ImpactEndDateTime: p("2026-12-31T23:00:00+01:00"),
            ImpactedLineRef: ["H", "15"],
            Message: [
              { MessageZoneRef: "title", MessageText: [{ Lang: "FR", Value: "Mouvement <b>social</b>" }, { Lang: "DE", Value: "Streik" }] },
              { MessageZoneRef: "period", MessageText: [{ Lang: "FR", Value: "Le 31/12/2026" }] },
              { MessageZoneRef: "details", MessageText: [{ Lang: "FR", Value: "<p>La ligne H circule toutes les 16 &agrave; 24 minutes.</p><ul><li>Bus 15 : service all&eacute;g&eacute;</li></ul>" }] },
            ],
          },
        },
        {
          InfoMessageIdentifier: "m-works",
          InfoChannelRef: "Works",
          Content: {
            ImpactStartDateTime: p("2027-01-05T00:00:00+01:00"),
            ImpactEndDateTime: p("2027-01-10T23:00:00+01:00"),
            ImpactedLineRef: ["A"],
            Message: [
              { MessageZoneRef: "title", MessageText: [{ Lang: "FR", Value: "Travaux à venir" }] },
              { MessageZoneRef: "period", MessageText: [{ Lang: "FR", Value: "Du 05/01 au 10/01" }] },
            ],
          },
        },
        {
          InfoMessageIdentifier: "m-old",
          InfoChannelRef: "Disruption",
          Content: {
            ImpactEndDateTime: p("2026-12-30T00:00:00+01:00"),
            Message: [{ MessageZoneRef: "title", MessageText: [{ Lang: "FR", Value: "Terminé" }] }],
          },
        },
        {
          InfoMessageIdentifier: "m-dup",
          InfoChannelRef: "Works",
          Content: {
            ImpactedLineRef: ["B"],
            Message: [
              { MessageZoneRef: "title", MessageText: [{ Lang: "FR", Value: "Travaux B" }] },
              { MessageZoneRef: "details", MessageText: [{ Lang: "FR", Value: "Détail B" }] },
            ],
          },
        },
      ],
    }],
  },
});
