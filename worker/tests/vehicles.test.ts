import { test } from "node:test";
import assert from "node:assert/strict";
import { parseEstimatedTimetable, Realtime, type Course } from "../src/realtime";
import { buildChains, tripCode, vehiclesAt } from "../src/vehicles";
import { BASE_T, STOP_POINTS, TIMETABLE } from "./helpers";

const at = (isoParis: string): number => Date.parse(isoParis);

// la photo reste valable 1 h (ET_POLL_S 30 + STALE_REALTIME_S 3600) pour suivre toute la journée de la fixture
function loaded(staleS = 3600): Realtime {
  const rt = new Realtime(30, staleS);
  rt.setStopIndex(STOP_POINTS);
  // terminus de la fixture (absents de STOP_POINTS pour ne pas changer les tests SIRI)
  rt.stopPos.set("TERM_01", { lat: 48.584, lon: 7.76 });
  rt.stopPos.set("TERM_02", { lat: 48.59, lon: 7.76 });
  rt.applyParsed(parseEstimatedTimetable(TIMETABLE), BASE_T);
  return rt;
}

test("tripCode : terminus, ligne, date et heure de départ prévue (heure de Paris)", () => {
  const p = parseEstimatedTimetable(TIMETABLE);
  const j1 = p.list.find(c => c.id === "j1")!;
  assert.equal(tripCode(j1), "homa2612312101");
  // si le départ prévu n'est pas publié, l'heure du premier arrêt sert de repère
  const c: Course = { id: "x", line: "40", dest: "", realTime: true, mode: "bus", calls: [{ code: "A", name: "Ancien arrêt", arr: at("2026-07-01T08:05:00+02:00"), dep: at("2026-07-01T08:05:00+02:00") }] };
  assert.equal(tripCode(c), "anc402607010805");
  assert.equal(tripCode({ ...c, calls: [{ code: "A", name: "", arr: NaN, dep: NaN }] }), "");
});

test("buildChains : une course succède à celle qui vient d'arriver au même terminus (même ligne)", () => {
  const mk = (id: string, from: string, to: string, a: number, b: number): Course => ({
    id, line: "A", dest: to, realTime: true, mode: "tram",
    calls: [{ code: from, name: from, arr: a, dep: a }, { code: to, name: to, arr: b, dep: b }],
  });
  const T = at("2026-12-31T10:00:00+01:00");
  const c1 = mk("c1", "Nord", "Sud", T, T + 10 * 60_000);
  const c2 = mk("c2", "Sud", "Nord", T + 20 * 60_000, T + 35 * 60_000);
  const c3 = mk("c3", "Sud", "Nord", T + 70 * 60_000, T + 85 * 60_000); // 60 min après l'arrivée de c1 : trop tard (40 min max)
  const chains = buildChains([c1, c2, c3]);
  assert.equal(chains.get("c2")?.id, "c1");
  assert.equal(chains.has("c3"), false);
  assert.equal(chains.has("c1"), false);
});

test("vehiclesAt : véhicule en route, puis à quai ; avant le départ il n'est pas encore affiché", () => {
  const rt = loaded();
  // 21:00:40 : la course A n'a pas encore quitté son terminus de départ (21:01:20) et aucun véhicule ne l'y attend
  assert.deepEqual(vehiclesAt(rt, at("2026-12-31T21:00:40+01:00")).vehicles, []);

  // 21:03 : il roule entre Homme de Fer (412D) et Martin Schongauer (414D)
  const v1 = vehiclesAt(rt, at("2026-12-31T21:03:00+01:00"));
  assert.equal(v1.at, BASE_T);
  assert.equal(v1.vehicles.length, 1);
  const moving = v1.vehicles[0];
  assert.equal(moving.id, "j1");
  assert.equal(moving.line, "A");
  assert.equal(moving.dest, "Illkirch");
  assert.equal(moving.m, "tram");
  assert.equal(moving.rt, true);
  assert.equal(moving.n, "homa2612312101");
  assert.deepEqual(moving.a, [48.583, 7.745, at("2026-12-31T21:01:20+01:00")]);
  assert.deepEqual(moving.b, [48.590, 7.750, at("2026-12-31T21:05:00+01:00")]);
  assert.ok(moving.h > 0 && moving.h < 90); // direction nord-est
  assert.ok(moving.s !== undefined && moving.s > 5 && moving.s <= 60, `vitesse estimée: ${moving.s}`);
  assert.deepEqual(moving.next, [
    ["Martin Schongauer", at("2026-12-31T21:05:00+01:00")],
    ["Terminus", at("2026-12-31T21:10:00+01:00")],
  ]);

  // 21:05:10 : à quai à Martin Schongauer (arrivée 21:05:00, départ 21:05:30)
  const v2 = vehiclesAt(rt, at("2026-12-31T21:05:10+01:00"));
  assert.equal(v2.vehicles.length, 1);
  const stopped = v2.vehicles[0];
  assert.equal(stopped.id, "j1");
  assert.deepEqual(stopped.a, [48.590, 7.750, at("2026-12-31T21:05:30+01:00")]);
  assert.deepEqual(stopped.b, stopped.a);
  assert.equal(stopped.s, 0);
  assert.ok(stopped.h > 90 && stopped.h < 180, `cap vers le terminus sud-est : ${stopped.h}`); // vers le terminus (sud-est)
  assert.deepEqual(stopped.next, [["Terminus", at("2026-12-31T21:10:00+01:00")]]);
});

test("vehiclesAt : fin de course passée, et course 40 à quai au terminus", () => {
  const rt = loaded();
  // 21:30 : le tram A est arrivé (fin 21:10) ; aucun autre véhicule en circulation dans la fixture
  const v = vehiclesAt(rt, at("2026-12-31T21:30:00+01:00"));
  assert.deepEqual(v.vehicles, []);
  // 21:59:30 : la course 40 (bus) est à quai à Homme de Fer (arrivée 21:59, départ 22:00)
  const bus = vehiclesAt(rt, at("2026-12-31T21:59:30+01:00"));
  assert.equal(bus.vehicles.length, 1);
  assert.equal(bus.vehicles[0].line, "40");
  assert.equal(bus.vehicles[0].m, "bus");
  assert.equal(bus.vehicles[0].w, undefined);
  assert.deepEqual(bus.vehicles[0].next, [["Unterelsau", at("2026-12-31T22:15:00+01:00")]]);
  assert.ok(bus.vehicles[0].n?.startsWith("anc40261231"));
});

test("vehiclesAt : attente à quai au terminus quand la course précédente est arrivée", () => {
  const T = at("2026-12-31T10:00:00+01:00");
  const rt = new Realtime(30, 120);
  rt.loadedAt = T + 15 * 60_000;
  rt.stopPos = new Map([["NORD", { lat: 48.58, lon: 7.74 }], ["SUD", { lat: 48.59, lon: 7.75 }]]);
  const c1: Course = { id: "c1", line: "A", dest: "Sud", realTime: true, mode: "tram", calls: [{ code: "NORD", name: "Nord", arr: T, dep: T }, { code: "SUD", name: "Sud", arr: T + 10 * 60_000, dep: T + 10 * 60_000 }] };
  const c2: Course = { id: "c2", line: "A", dest: "Nord", realTime: true, mode: "tram", calls: [{ code: "SUD", name: "Sud", arr: T + 20 * 60_000, dep: T + 20 * 60_000 }, { code: "NORD", name: "Nord", arr: T + 35 * 60_000, dep: T + 35 * 60_000 }] };
  rt.courses = [c1, c2];
  const now = T + 15 * 60_000;
  const res = vehiclesAt(rt, now);
  assert.equal(res.at, now);
  assert.equal(res.vehicles.length, 1);
  const v = res.vehicles[0];
  assert.equal(v.id, "c2");
  assert.equal(v.w, true);
  assert.deepEqual(v.a, [48.59, 7.75, T + 20 * 60_000]);
  assert.deepEqual(v.b, v.a);
  assert.deepEqual(v.next, [["Nord", T + 35 * 60_000]]);
  assert.equal(v.s, undefined);
});

test("vehiclesAt : photo absente ou périmée → aucun véhicule", () => {
  const rt = loaded(120); // fraîcheur 150 s
  assert.deepEqual(vehiclesAt(rt, BASE_T + 151_000).vehicles, []);
  assert.equal(vehiclesAt(rt, BASE_T + 151_000).at, null);
});
