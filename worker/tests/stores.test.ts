import { test } from "node:test";
import assert from "node:assert/strict";
import { bikeForecast, Forecaster, parkForecast } from "../src/forecast";
import { PunctualityStore } from "../src/punctuality";
import type { Course } from "../src/realtime";
import { memoryDb, sqliteSql } from "./helpers";

/* ---------------- prévisions ---------------- */

test("Forecaster : moyenne glissante par créneau demi-heure, prévision sûre ou incertaine", () => {
  const sql = sqliteSql(memoryDb());
  const fc = new Forecaster(sql, "velhop");
  // jeudi 31 décembre 2026, créneau 10 h 00-10 h 30 (semaine, créneau 20)
  const t1 = Date.parse("2026-12-31T10:01:00+01:00");
  const t2 = Date.parse("2026-12-31T10:10:00+01:00");
  const t3 = Date.parse("2026-12-31T10:20:00+01:00");
  // 3 relevés pour la station 123 sur le créneau courant
  fc.record(new Map([["123", [3, 5]], ["456", [0, 3]]]), t1);
  fc.record(new Map([["123", [6, 4]], ["456", [0, 3]]]), t2);
  fc.record(new Map([["123", [9, 3]], ["456", [0, 3]]]), t3);
  // 3 relevés sur le créneau suivant (10 h 30-10 h 50) : (7;3), (6;4), (5;5) → moyenne (6;4)
  // le dernier relevé (t3 + 30 min) devient la « situation actuelle » : (5;5)
  const nextVals: [number, number][] = [[7, 3], [6, 4], [5, 5]];
  for (const [i, tt] of [t1 + 30 * 60_000, t2 + 30 * 60_000, t3 + 30 * 60_000].entries()) {
    fc.record(new Map([["123", nextVals[i]]]), tt);
  }
  // valeur stockée : n=3, a=(3+6+9)/3=6, b=(5+4+3)/3=4 ; créneau suivant : a=6, b=4
  const avg = sql.exec<{ n: number; a: number; b: number; zero: number }>("SELECT n, a, b, zero FROM fc_avg WHERE kind = 'velhop' AND id = '123' AND k = 'W|20'").toArray()[0];
  assert.deepEqual(avg, { n: 3, a: 6, b: 4, zero: 0 });
  const avgNext = sql.exec<{ n: number; a: number; b: number }>("SELECT n, a, b FROM fc_avg WHERE kind = 'velhop' AND id = '123' AND k = 'W|21'").toArray()[0];
  assert.deepEqual(avgNext, { n: 3, a: 6, b: 4 });
  // la station 456 est toujours à zéro : part du temps à zéro = 1
  const zero = sql.exec<{ zero: number }>("SELECT zero FROM fc_avg WHERE kind = 'velhop' AND id = '456' AND k = 'W|20'").toArray()[0];
  assert.equal(zero.zero, 1);

  const pts = fc.forecast("123", t3)!;
  assert.equal(pts.length, 1 + 8); // maintenant (dernier relevé, 10 h 50) + créneaux de 10 h 30 à 14 h 00
  // maintenant : valeurs du dernier relevé
  assert.deepEqual(pts[0], { t: t3 + 30 * 60_000, free: 5, other: 5, zero: 0, sure: true });
  // 10 h 30 : moyenne (6;4), écart actuel (5-6, 5-4) atténué par exp(-10 min / 60 min)
  const w = Math.exp(-(pts[1].t - t3) / 3_600_000);
  assert.equal(pts[1].t, Date.parse("2026-12-31T10:30:00+01:00"));
  assert.equal(pts[1].free, Math.round(6 - 1 * w));
  assert.equal(pts[1].other, Math.round(4 + 1 * w));
  assert.equal(pts[1].sure, false); // n = 3 < 6
  // 11 h 00 : pas d'historique → situation actuelle, incertaine
  assert.deepEqual(pts[2], { t: Date.parse("2026-12-31T11:00:00+01:00"), free: 5, other: 5, zero: 0, sure: false });
  assert.equal(fc.forecast("inconnue", t3), null);
  assert.equal(fc.status().lieux, 2);
  assert.equal(fc.status().dernier_releve, new Date(t3 + 30 * 60_000).toISOString());

  // adaptation : la moyenne ne dépasse pas MAX_N = 12 relevés
  for (let i = 0; i < 20; i++) fc.record(new Map([["789", [10, 10]]]), t1);
  const n789 = sql.exec<{ n: number; a: number }>("SELECT n, a FROM fc_avg WHERE id = '789'").toArray()[0];
  assert.deepEqual(n789, { n: 12, a: 10 });
});

test("Forecaster : « sure » à partir de 6 relevés et formes bikeForecast / parkForecast", () => {
  const sql = sqliteSql(memoryDb());
  const fv = new Forecaster(sql, "velhop"), fp = new Forecaster(sql, "pr");
  // jeudi 31 décembre 2026, 10 h 05 (créneau 20)
  const t = Date.parse("2026-12-31T10:05:00+01:00");
  // 6 jours de semaine différents à 10 h 35 (créneau 21) : 6 relevés → prévision sure
  const days = ["2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31", "2027-01-01", "2027-01-04"];
  for (const d of days) {
    fv.record(new Map([["123", [8, 2]]]), Date.parse(`${d}T10:35:00+01:00`));
    fp.record(new Map([["pr-ducs", [200, 400]]]), Date.parse(`${d}T10:35:00+01:00`));
  }
  // 3 jours seulement à 11 h 35 (créneau 23), avec des valeurs différentes : moyenne (9 ; 1,7)
  const vals: [number, number][] = [[6, 4], [9, 1], [12, 0]];
  for (const [i, d] of ["2026-12-28", "2026-12-29", "2026-12-30"].entries()) {
    fv.record(new Map([["123", vals[i]]]), Date.parse(`${d}T11:35:00+01:00`));
  }
  // relevé courant du jeudi 31 à 10 h 05 : (8 ; 2)
  fv.record(new Map([["123", [8, 2]]]), t);
  fp.record(new Map([["pr-ducs", [200, 400]]]), t);

  const bike = bikeForecast(fv, "velhop-123", t)!;
  assert.equal(bike.points.length, 1 + 8); // maintenant + 10 h 30 … 14 h 00
  // maintenant : dernier relevé
  assert.deepEqual(bike.points[0], { t, bikes: 8, docks: 2, empty: 0, sure: true });
  // 10 h 30 (créneau 21) : 6 relevés → moyenne (8 ; 2), sure
  assert.deepEqual(bike.points[1], { t: Date.parse("2026-12-31T10:30:00+01:00"), bikes: 8, docks: 2, empty: 0, sure: true });
  // 11 h 00 (créneau 22) : pas d'historique → situation actuelle, incertain
  assert.deepEqual(bike.points[2], { t: Date.parse("2026-12-31T11:00:00+01:00"), bikes: 8, docks: 2, empty: 0, sure: false });
  // 11 h 30 (créneau 23) : 3 relevés → moyenne arrondie (9 ; 1,7 → 1 libre, 1 reste sur 10), incertain
  assert.deepEqual(bike.points[3], { t: Date.parse("2026-12-31T11:30:00+01:00"), bikes: 9, docks: 1, empty: 0, sure: false });

  const park = parkForecast(fp, "pr-ducs", t)!;
  assert.deepEqual(park.points[0], { t, free: 200, total: 600, full: 0, sure: true });
  assert.deepEqual(park.points[1], { t: Date.parse("2026-12-31T10:30:00+01:00"), free: 200, total: 600, full: 0, sure: true });
  assert.equal(park.points[2].sure, false);
  assert.equal(parkForecast(fp, "pr-inconnu", t), null);
  // les deux sources sont indépendantes
  assert.equal(fv.status().lieux, 1);
  assert.equal(fp.status().lieux, 1);
});

/* ---------------- ponctualité ---------------- */

function course(id: string, line: string, dep: number, aim: number, opts: { realTime?: boolean; mode?: string } = {}): Course {
  return {
    id, line, dest: "", realTime: opts.realTime ?? true, mode: opts.mode ?? "bus",
    calls: [
      { code: "A", name: "A", arr: dep, dep, ...(aim !== undefined ? { aim } : {}) },
      { code: "B", name: "B", arr: dep + 10 * 60_000, dep: dep + 10 * 60_000, aim: dep + 10 * 60_000 + 300_000 },
    ],
  };
}

test("PunctualityStore : retard, avance, exclusions (théorique, TER, coupure)", () => {
  const db = memoryDb();
  const store = new PunctualityStore(sqliteSql(db));
  const now1 = Date.parse("2026-12-31T10:15:00+01:00"); // jeudi, créneau 20 → plage « j »
  // 24 courses de la ligne B, chacune 290 s après l'horaire prévu (en retard > 3 min)
  const batch1: Course[] = [];
  for (let i = 0; i < 24; i++) batch1.push(course("b" + i, "B", now1 - 10_000, now1 - 10_000 - 290_000));
  // ignorées : course théorique, course TER, course sans horaire prévu
  batch1.push(course("x1", "X", now1 - 10_000, now1 - 10_000 - 290_000, { realTime: false }));
  batch1.push(course("x2", "X", now1 - 10_000, now1 - 10_000 - 290_000, { mode: "ter" }));
  const noAim: Course = { id: "x3", line: "X", dest: "", realTime: true, mode: "bus", calls: [{ code: "A", name: "A", arr: now1 - 10_000, dep: now1 - 10_000 }, { code: "B", name: "B", arr: now1 + 60_000, dep: now1 + 60_000 }] };
  batch1.push(noAim);
  const added1 = store.record(batch1, now1);
  assert.equal(added1, 1); // une seule ligne agrégée : B|W|j

  // 30 s plus tard : une course C avec 90 s d'avance (en avance > 1 min)
  const now2 = now1 + 30_000;
  const c = course("c1", "C", now2 - 10_000, now2 - 10_000 + 90_000);
  assert.equal(store.record([c], now2), 1);

  const lineB = store.stats("B", 30, now2) as { since: string; days: number; line: string; all: { n: number; avg: number; late: number; early: number; onTime: number }; byDay: Record<string, { n: number }>; byBand: Record<string, { n: number }> };
  assert.equal(lineB.line, "B");
  assert.equal(lineB.since, "20261231");
  assert.deepEqual(lineB.all, { n: 24, avg: 290, late: 100, early: 0, onTime: 0 });
  assert.equal(lineB.byDay["W"].n, 24);
  assert.equal(lineB.byBand["W|j"].n, 24);
  // ligne C : en avance
  const lineC = store.stats("C", 30, now2) as { all: { n: number; avg: number; late: number; early: number; onTime: number } };
  assert.deepEqual(lineC.all, { n: 1, avg: -90, late: 0, early: 100, onTime: 0 });
  // réseau : seules les lignes avec au moins 20 passages apparaissent, triées par ponctualité
  const net = store.stats(null, 30, now2) as { lines: { line: string; n: number; onTime: number }[] };
  assert.deepEqual(net.lines.map(l => [l.line, l.n]), [["B", 24]]);

  // une coupure de plus de 10 minutes n'est pas rattrapée
  const later = now2 + 11 * 60_000;
  assert.equal(store.record([course("z", "B", later - 10_000, later - 10_000 - 10_000)], later), 0);
  // fenêtre de 30 jours : un relevé de janvier 2027 n'entre plus dans les stats de février
  const feb = Date.parse("2027-02-15T10:00:00+01:00");
  const netFeb = store.stats(null, 30, feb) as { since: string | null; lines: unknown[] };
  assert.equal(netFeb.since, null);
  assert.deepEqual(netFeb.lines, []);

  // les lignes sont reprises de la base après un redémarrage
  const store2 = new PunctualityStore(sqliteSql(db));
  const again = store2.stats("B", 30, now2) as { all: { n: number } };
  assert.equal(again.all.n, 24);
  assert.equal(store.status().jours, 1);
});

test("PunctualityStore : type de jour (samedi, dimanche) et plage horaire", () => {
  const store = new PunctualityStore(sqliteSql(memoryDb()));
  // samedi 2 janvier 2027, 07:10 (pointe du matin, créneau 14) ; et dimanche 3 janvier 2027, 17:20 (pointe du soir, créneau 34)
  const sat = Date.parse("2027-01-02T07:10:00+01:00");
  const sun = Date.parse("2027-01-03T17:20:00+01:00");
  store.record([course("s", "15", sat - 5_000, sat - 5_000 - 240_000)], sat);
  // un relevé intermédiaire (vide) pour que l'écart entre samedi et dimanche ne soit pas vu comme une coupure
  store.record([], sun - 60_000);
  store.record([course("d", "15", sun - 5_000, sun - 5_000 + 120_000)], sun);
  const stats = store.stats("15", 30, sun) as { byDay: Record<string, { n: number; late: number; early: number }>; byBand: Record<string, { n: number }> };
  assert.deepEqual(Object.keys(stats.byDay).sort(), ["D", "S"]);
  assert.equal(stats.byDay["S"].late, 100);
  assert.equal(stats.byDay["D"].early, 100);
  assert.deepEqual(Object.keys(stats.byBand).sort(), ["D|ps", "S|pm"]);
  assert.equal(stats.byBand["S|pm"].n, 1);
  assert.equal(stats.byBand["D|ps"].n, 1);
});
