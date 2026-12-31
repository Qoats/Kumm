import { test } from "node:test";
import assert from "node:assert/strict";
import { parseEstimatedTimetable, Realtime } from "../src/realtime";
import { BASE_T, STOP_POINTS, TIMETABLE } from "./helpers";

const iso = (isoParis: string): number => Date.parse(isoParis);

function loaded(): Realtime {
  const rt = new Realtime(30, 120);
  rt.setStopIndex(STOP_POINTS);
  const parsed = parseEstimatedTimetable(TIMETABLE);
  rt.applyParsed(parsed, BASE_T);
  return rt;
}

test("parseEstimatedTimetable : courses, arrêts passés, terminus et suppressions", () => {
  const p = parseEstimatedTimetable(TIMETABLE);
  assert.equal(p.courses, 4);
  assert.equal(p.passages, 6);
  assert.equal(p.validUntil, new Date(iso("2026-12-31T20:59:30+01:00")).toISOString());
  assert.equal(p.list.length, 3); // la course annulée (j3) n'a pas de véhicule

  const j1 = p.list.find(c => c.id === "j1")!;
  assert.equal(j1.mode, "tram");
  assert.equal(j1.line, "A");
  assert.equal(j1.dest, "Illkirch");
  assert.equal(j1.realTime, true);
  assert.equal(j1.dir, "1");
  assert.equal(j1.calls.length, 3);
  assert.equal(j1.calls[0].aim, iso("2026-12-31T21:00:00+01:00"));
  assert.equal(j1.aimed, iso("2026-12-31T21:01:00+01:00"));

  const j2 = p.list.find(c => c.id === "j2")!;
  assert.equal(j2.realTime, false);
  assert.equal(j2.calls.length, 3);
  // premier arrêt sans heure : déjà passé, heure estimée une minute avant le suivant
  assert.equal(j2.calls[0].code, "900A");
  assert.equal(j2.calls[0].est, true);
  assert.equal(j2.calls[0].dep, j2.calls[1].arr - 60_000);

  const j4 = p.list.find(c => c.id === "j4")!;
  assert.deepEqual(j4.calls.map(c => c.code), ["412A", "TERM_04"]); // arrêt supprimé retiré de la course

  const v412D = p.byCode.get("412D")!;
  assert.deepEqual(v412D.map(v => v.line), ["A", "C"]);
  assert.equal(v412D[0].realTime, true);
  assert.equal(v412D[1].cancelled, true);
  const cancelledVisit = p.byCode.get("414D")!.find(v => v.cancelled)!;
  assert.equal(cancelledVisit.line, "B");
  assert.equal(p.byCode.has("TERM_01"), false); // terminus jamais proposé comme passage
});

test("setStopIndex : alias des codes d'arrêt et positions des quais", () => {
  const rt = loaded();
  assert.deepEqual(rt.aliases.get("412"), ["412D", "412A"]);
  assert.deepEqual(rt.aliases.get("412D"), ["412D"]);
  assert.deepEqual(rt.aliases.get("HOMF_04"), ["412D"]);
  assert.deepEqual(rt.aliases.get("412A"), ["412A"]); // le code de quai reste prioritaire sur l'alias sans suffixe
  assert.deepEqual(rt.stopPos.get("412D"), { lat: 48.583, lon: 7.745 });
  assert.equal(rt.stopPos.size, 4);
});

test("applyParsed : quais appris (modes et lignes) et JSON", () => {
  const rt = new Realtime(30, 120);
  rt.setStopIndex(STOP_POINTS);
  const deltas = rt.applyParsed(parseEstimatedTimetable(TIMETABLE), BASE_T);
  assert.ok(deltas.length > 0);
  assert.equal(rt.quayModesJson()["412D"], "tram");
  assert.equal(rt.quayModesJson()["412A"], "bus+tram");
  assert.equal(rt.quayModesJson()["900A"], "bus");
  assert.equal(rt.quayModesJson()["414D"], "tram");
  assert.deepEqual(rt.quayLinesJson()["412A"], ["40", "B"]);
  assert.deepEqual(rt.quayLinesJson()["412D"], ["A"]);
  assert.deepEqual(rt.quayLinesJson()["414D"], ["A"]);
  // une deuxième photo sans nouveauté ne signale aucun changement
  assert.deepEqual(rt.applyParsed(parseEstimatedTimetable(TIMETABLE), BASE_T + 30_000), []);
  // les quais appris se rechargent depuis la base
  const rt2 = new Realtime(30, 120);
  rt2.loadQuays([{ code: "412D", modes: "tram", lines: "A|C" }]);
  assert.equal(rt2.quayModesJson()["412D"], "tram");
  assert.deepEqual(rt2.quayLinesJson()["412D"], ["A", "C"]);
});

test("stopMonitoringFromSnapshot : réponse SIRI par code de quai, alias et plusieurs quais", () => {
  const rt = loaded();
  const one = JSON.parse(rt.stopMonitoringFromSnapshot("412D", BASE_T)!) as { ServiceDelivery: { StopMonitoringDelivery: { MonitoredStopVisit: { MonitoringRef: string; MonitoredVehicleJourney: { PublishedLineName: string; MonitoredCall: { ExpectedDepartureTime: string; AimedDepartureTime?: string; DepartureStatus?: string; StopPointRef: string }; Extension: { IsRealTime: boolean } } }[] }[] } };
  const visits = one.ServiceDelivery.StopMonitoringDelivery[0].MonitoredStopVisit;
  assert.equal(visits.length, 2);
  assert.equal(visits[0].MonitoringRef, "412D");
  assert.equal(visits[0].MonitoredVehicleJourney.MonitoredCall.StopPointRef, "412D");
  assert.equal(visits[0].MonitoredVehicleJourney.MonitoredCall.ExpectedDepartureTime, new Date(iso("2026-12-31T21:01:20+01:00")).toISOString());
  assert.equal(visits[0].MonitoredVehicleJourney.Extension.IsRealTime, true);
  assert.equal("AimedDepartureTime" in visits[0].MonitoredVehicleJourney.MonitoredCall, false);
  // passage annulé : statut « cancelled », horaire théorique publié, IsRealTime faux
  assert.equal(visits[1].MonitoredVehicleJourney.MonitoredCall.DepartureStatus, "cancelled");
  assert.equal(visits[1].MonitoredVehicleJourney.Extension.IsRealTime, false);
  assert.ok(visits[1].MonitoredVehicleJourney.MonitoredCall.AimedDepartureTime);

  // code logique « 412 » : tous ses quais, MonitoringRef = le code demandé
  const byLogical = JSON.parse(rt.stopMonitoringFromSnapshot("412", BASE_T)!) as { ServiceDelivery: { StopMonitoringDelivery: { MonitoredStopVisit: { MonitoringRef: string; MonitoredVehicleJourney: { MonitoredCall: { StopPointRef: string; ExpectedDepartureTime: string } } }[] }[] } };
  const lv = byLogical.ServiceDelivery.StopMonitoringDelivery[0].MonitoredStopVisit;
  assert.equal(lv.length, 4);
  assert.ok(lv.every(v => v.MonitoringRef === "412"));
  assert.deepEqual(lv.map(v => v.MonitoredVehicleJourney.MonitoredCall.StopPointRef), ["412D", "412A", "412D", "412A"]);

  // plusieurs quais (relais) : MonitoringRef = code de quai réel, tri par heure
  const multi = JSON.parse(rt.stopMonitoringFromSnapshot(["412D", "414D"], BASE_T)!) as { ServiceDelivery: { StopMonitoringDelivery: { MonitoredStopVisit: { MonitoringRef: string }[] }[] } };
  assert.deepEqual(multi.ServiceDelivery.StopMonitoringDelivery[0].MonitoredStopVisit.map(v => v.MonitoringRef), ["412D", "414D", "412D", "414D"]);

  // code inconnu ou aucun passage
  assert.equal(rt.stopMonitoringFromSnapshot("INCONNU", BASE_T), null);
  assert.equal(rt.stopMonitoringFromSnapshot("900A", BASE_T), null);
});

test("stopMonitoringFromSnapshot : fraîcheur (photo et ValidUntil)", () => {
  const rt = loaded();
  // photo trop ancienne (> ET_POLL_S + STALE_REALTIME_S = 150 s ; à exactement 150 s elle est encore servie)
  assert.equal(rt.stopMonitoringFromSnapshot("412D", BASE_T + 150_001), null);
  assert.ok(rt.stopMonitoringFromSnapshot("412D", BASE_T + 150_000));
  // pour plusieurs quais, la photo doit aussi être encore valide (ValidUntil 20:59:30)
  const validMs = iso("2026-12-31T20:59:30+01:00") - BASE_T;
  assert.ok(rt.snapshotIsCurrent(BASE_T + validMs - 1));
  assert.equal(rt.snapshotIsCurrent(BASE_T + validMs + 1), false);
  assert.equal(rt.stopMonitoringFromSnapshot(["412D", "414D"], BASE_T + validMs + 1), null);
  // un seul quai reste servi tant que la photo est assez fraîche
  assert.ok(rt.stopMonitoringFromSnapshot("412D", BASE_T + validMs + 1000));
});

test("upcomingFor et nearestWithDepartures", () => {
  const rt = loaded();
  const up = rt.upcomingFor(["412A"], BASE_T)!;
  assert.deepEqual(up.map(v => [v.line, v.time, v.rt]), [
    ["B", iso("2026-12-31T21:15:00+01:00"), false],
    ["40", iso("2026-12-31T22:00:00+01:00"), false],
  ]);
  assert.equal(up[1].stopName, "Homme de Fer");
  // trop ancien : plus de passages
  assert.equal(rt.upcomingFor(["412A"], BASE_T + 151_000), null);

  const near = rt.nearestWithDepartures(48.5832, 7.7452, BASE_T)!;
  assert.equal(near.name, "Homme de Fer");
  assert.deepEqual(near.codes, ["412D", "412A"]);
  assert.ok(near.dist >= 0 && near.dist < 100);
  // loin de tout arrêt : rien
  assert.equal(rt.nearestWithDepartures(48.70, 7.90, BASE_T), null);
});

test("applyParsed : courses terminées gardées 45 min pour l'attente au terminus", () => {
  const rt = loaded();
  const empty = { byCode: new Map(), validUntil: "", timestamp: "", courses: 0, passages: 0, list: [] };
  rt.applyParsed(empty, BASE_T + 60_000);
  // j1 (fin 21:10), j2 (fin 22:15), j4 (fin 21:35) : toutes gardées
  assert.deepEqual(rt.courses.map(c => c.id).sort(), ["j1", "j2", "j4"]);
  // à 22:30, seules les courses finissant après 21:45 restent (j2 : 22:15)
  rt.applyParsed(empty, iso("2026-12-31T22:30:00+01:00"));
  assert.deepEqual(rt.courses.map(c => c.id), ["j2"]);
  // les quais appris ne sont pas oubliés
  assert.equal(rt.quayModesJson()["412D"], "tram");
});

test("status : compteurs de santé", () => {
  const rt = loaded();
  const st = rt.status(BASE_T + 5000);
  assert.equal(st.age_s, 5);
  assert.equal(st.chargements, 1);
  assert.equal(st.courses, 4);
  assert.equal(st.passages, 6);
  assert.equal(st.codes_connus, rt.aliases.size);
  rt.markFailure("boom");
  assert.equal(rt.status(BASE_T).derniere_erreur, "boom");
  assert.equal(rt.counts.echecs, 1);
});
